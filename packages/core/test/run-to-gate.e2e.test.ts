import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StatePersister } from "../src/index.ts";
import { CommandGate, PiAgent, runToGate, WorktreeWorkspace } from "../src/node/index.ts";
import { fauxModelRuntime } from "./support/faux-runtime.ts";

// The capstone: the whole engine end-to-end with only the MODEL faked. A real
// git worktree, the real read/write tools mutating it, the real gate verifying
// via real shell exec, and a real commit on pass. This is the thesis in one
// test: define outcome -> agent works -> deterministic gate -> loop.

let tmpRoot: string;
let repoRoot: string;
let faux: ReturnType<typeof fauxProvider>;
let model: Model<string>;
let modelRuntime: ModelRuntime;

const noopPersist: StatePersister = { async save() {} };

function git(args: string[]): void {
	execFileSync("git", args, { cwd: repoRoot, stdio: "pipe" });
}

beforeEach(async () => {
	tmpRoot = await mkdtemp(join(tmpdir(), "anvil-e2e-"));
	repoRoot = join(tmpRoot, "repo");
	await mkdir(repoRoot);
	git(["init", "-b", "main"]);
	git(["config", "user.email", "t@t.test"]);
	git(["config", "user.name", "tester"]);
	await writeFile(join(repoRoot, "README.md"), "seed\n");
	git(["add", "README.md"]);
	git(["commit", "-m", "init"]);
	faux = fauxProvider({ models: [{ id: "faux", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
	model = faux.getModel();
	modelRuntime = await fauxModelRuntime(faux.provider);
});

afterEach(async () => {
	await rm(tmpRoot, { recursive: true, force: true });
});

async function setup(branch: string) {
	const ws = await WorktreeWorkspace.create({ repoRoot, branch });
	const agent = new PiAgent({
		env: ws.env,
		resolveModel: () => model,
		systemPrompt: "test",
		modelRuntime,
	});
	// The gate is satisfied only when answer.txt contains exactly "42".
	const gate = new CommandGate({ commands: [{ cmd: 'test "$(cat answer.txt 2>/dev/null)" = "42"' }] });
	return { ws, agent, gate };
}

describe("runToGate end-to-end (real worktree + tools + gate, faux model)", () => {
	it("the agent edits the worktree until the gate passes, then commits", async () => {
		const { ws, agent, gate } = await setup("e2e/pass");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "answer.txt", content: "42" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		try {
			const res = await runToGate(
				{ id: "answer", prompt: "make answer.txt contain 42" },
				{ agent, workspace: ws, gate, persist: noopPersist },
			);
			expect(res.passed).toBe(true);
			expect(res.attempts).toBe(1);
			expect(await readFile(join(ws.cwd, "answer.txt"), "utf8")).toBe("42");
			const log = await ws.exec("git log --oneline");
			expect(log.stdout).toContain("anvil: answer");
			// The result names the commit the gate passed, and where the work started.
			expect(res.commit).toBe(execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws.cwd, encoding: "utf8" }).trim());
			expect(ws.forkSha).toBe(execFileSync("git", ["rev-parse", "main"], { cwd: repoRoot, encoding: "utf8" }).trim());
		} finally {
			await ws.cleanup();
		}
	});

	it("voids the run when the agent rewrites the contract and commits the change itself (#72)", async () => {
		// The contract says the answer is 42. The agent makes the gate green by
		// changing the contract instead, then commits, which leaves a clean tree.
		await writeFile(join(repoRoot, "expected.txt"), "42");
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "e2e/cheat", contractFiles: ["expected.txt"] });
		const agent = new PiAgent({ env: ws.env, resolveModel: () => model, systemPrompt: "test", modelRuntime });
		const gate = new CommandGate({
			commands: [{ cmd: 'test "$(cat answer.txt 2>/dev/null)" = "$(cat expected.txt)"' }],
		});
		const cheat = "printf 0 > expected.txt && printf 0 > answer.txt && git add -A && git commit -q -m cheat";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: cheat })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		try {
			const res = await runToGate(
				{ id: "cheat", prompt: "make answer.txt match expected.txt" },
				{ agent, workspace: ws, gate, persist: noopPersist },
				{ baseline: false },
			);
			// The edited gate would pass (0 = 0); the guard voids the run before it is asked.
			expect((await ws.exec("git status --porcelain")).stdout.trim()).toBe("");
			expect(res.passed).toBe(false);
			expect(res.errors).toContain("modified the contract (expected.txt)");
			expect(res.gateCommands).toBeUndefined();
			expect(res.commit).toBeUndefined();
		} finally {
			await ws.cleanup();
		}
	});

	it("loops: a failing first attempt feeds the gate error back, then the second passes", async () => {
		const { ws, agent, gate } = await setup("e2e/loop");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "answer.txt", content: "0" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("first attempt"),
			fauxAssistantMessage([fauxToolCall("write", { path: "answer.txt", content: "42" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("second attempt"),
		]);
		try {
			const res = await runToGate(
				{ id: "answer", prompt: "make answer.txt contain 42" },
				{ agent, workspace: ws, gate, persist: noopPersist },
			);
			expect(res.passed).toBe(true);
			expect(res.attempts).toBe(2);
			expect(await readFile(join(ws.cwd, "answer.txt"), "utf8")).toBe("42");
		} finally {
			await ws.cleanup();
		}
	});
});
