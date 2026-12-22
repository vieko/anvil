import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installCommand, matchesGlob, WorktreeWorkspace } from "../src/node/worktree-workspace.ts";

// Integration tests for the node-bound git adapter. These drive REAL git in a
// temp repo (git is deterministic, not flaky) — the engine/orchestration tests
// stay on fakes; the adapter is tested against the thing it adapts.

let tmpRoot: string;
let repoRoot: string;

function git(args: string[]): void {
	execFileSync("git", args, { cwd: repoRoot, stdio: "pipe" });
}

beforeEach(async () => {
	tmpRoot = await mkdtemp(join(tmpdir(), "anvil-wt-"));
	repoRoot = join(tmpRoot, "repo");
	await mkdir(repoRoot);
	git(["init", "-b", "main"]);
	git(["config", "user.email", "t@t.test"]);
	git(["config", "user.name", "tester"]);
	await writeFile(join(repoRoot, "hello.txt"), "world\n");
	git(["add", "hello.txt"]);
	git(["commit", "-m", "init"]);
});

afterEach(async () => {
	await rm(tmpRoot, { recursive: true, force: true });
});

describe("WorktreeWorkspace (real git)", () => {
	it("provisions an isolated worktree on a new branch and cleans it up", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "anvil/run-1" });
		expect(existsSync(ws.cwd)).toBe(true);
		expect(ws.cwd).not.toBe(repoRoot);
		expect(ws.branch).toBe("anvil/run-1"); // surfaced to RunRecord via the Workspace seam

		const branch = await ws.exec("git rev-parse --abbrev-ref HEAD");
		expect(branch.stdout.trim()).toBe("anvil/run-1");

		await ws.cleanup();
		expect(existsSync(ws.cwd)).toBe(false);
	});

	it("distinguishes a real failure from a command that could not run", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b2" });
		try {
			const ok = await ws.exec("echo hi");
			expect(ok.exitCode).toBe(0);
			expect(ok.stdout.trim()).toBe("hi");
			expect(ok.error).toBeUndefined();

			const failed = await ws.exec("exit 3");
			expect(failed.exitCode).toBe(3);
			expect(failed.error).toBeUndefined(); // ran and failed -> a REAL failure

			const timedOut = await ws.exec("sleep 5", { timeoutMs: 100 });
			expect(timedOut.error).toBe("timeout"); // could not run to completion
		} finally {
			await ws.cleanup();
		}
	});

	it("reads files from the worktree", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b3" });
		try {
			expect(await ws.readText("hello.txt")).toBe("world\n");
			expect(await ws.readText("nope.txt")).toBe(null);
			expect(await ws.exists("hello.txt")).toBe(true);
			expect(await ws.exists("nope.txt")).toBe(false);
		} finally {
			await ws.cleanup();
		}
	});

	it("commits changes and reports nothing-to-commit on a clean worktree", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b4" });
		try {
			expect(await ws.commit("no-op")).toBe(false);

			await writeFile(join(ws.cwd, "new.txt"), "added\n");
			expect(await ws.commit("anvil: add new.txt")).toBe(true);

			const log = await ws.exec("git log --oneline -1");
			expect(log.stdout).toContain("anvil: add new.txt");
		} finally {
			await ws.cleanup();
		}
	});

	it("links opted-in files into the worktree (--link)", async () => {
		await mkdir(join(repoRoot, "apps", "web"), { recursive: true });
		await writeFile(join(repoRoot, "apps", "web", ".env.local"), "SECRET=shh\n");
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b5", linkedFiles: ["**/.env.local"] });
		try {
			expect(await ws.exists("apps/web/.env.local")).toBe(true);
			expect(await ws.readText("apps/web/.env.local")).toBe("SECRET=shh\n");
		} finally {
			await ws.cleanup();
		}
	});

	it("skips the dependency install when there is no lockfile", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b6", install: true });
		try {
			expect(await ws.exists("node_modules")).toBe(false);
		} finally {
			await ws.cleanup();
		}
	});

	it("seeds a contract into the base and detects agent tampering (hard freeze)", async () => {
		await writeFile(join(repoRoot, "contract.test.ts"), "expect(true).toBe(true)\n");
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b7", contractFiles: ["contract.test.ts"] });
		try {
			// committed into the base -> present and clean
			expect(await ws.exists("contract.test.ts")).toBe(true);
			expect(await ws.assertContract()).toBeNull();
			const log = await ws.exec("git log --oneline -1");
			expect(log.stdout).toContain("seed contract");

			// the agent tampers with it -> a violation naming the path
			await writeFile(join(ws.cwd, "contract.test.ts"), "expect(true).toBe(false)\n");
			const violation = await ws.assertContract();
			expect(violation?.path).toBe("contract.test.ts");
			expect(violation?.diff).toContain("toBe(false)");
		} finally {
			await ws.cleanup();
		}
	});

	it("detects a contract edit the agent committed itself (#72)", async () => {
		await writeFile(join(repoRoot, "contract.test.ts"), "expect(true).toBe(true)\n");
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b7b", contractFiles: ["contract.test.ts"] });
		try {
			// The agent has a shell: it can commit its own edit, which moves HEAD and
			// leaves the working tree clean. The guard must still see the change.
			await writeFile(join(ws.cwd, "contract.test.ts"), "expect(true).toBe(false)\n");
			execFileSync("git", ["commit", "-am", "agent: weaken the contract"], { cwd: ws.cwd, stdio: "pipe" });
			expect((await ws.exec("git status --porcelain")).stdout.trim()).toBe("");
			const violation = await ws.assertContract();
			expect(violation?.path).toBe("contract.test.ts");
			expect(violation?.diff).toContain("toBe(false)");

			// A deleted contract is a violation too, committed or not.
			await rm(join(ws.cwd, "contract.test.ts"));
			execFileSync("git", ["commit", "-am", "agent: drop the contract"], { cwd: ws.cwd, stdio: "pipe" });
			expect((await ws.assertContract())?.path).toBe("contract.test.ts");
		} finally {
			await ws.cleanup();
		}
	});

	it("records the fork SHA, the seeded contract hashes and the current head", async () => {
		const content = "expect(true).toBe(true)\n";
		await writeFile(join(repoRoot, "contract.test.ts"), content);
		const forkSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b7c", contractFiles: ["contract.test.ts"] });
		try {
			// The fork SHA is the ref the worktree was cut from, before the seed commit.
			expect(ws.forkSha).toBe(forkSha);
			expect(ws.contract).toEqual([
				{ path: "contract.test.ts", sha256: createHash("sha256").update(content).digest("hex") },
			]);
			const seeded = await ws.committedHead();
			expect(seeded).toMatch(/^[0-9a-f]{40}$/);
			expect(seeded).not.toBe(forkSha);

			// Uncommitted work: no commit holds the worktree's content, so none is named.
			await writeFile(join(ws.cwd, "new.txt"), "data\n");
			expect(await ws.committedHead()).toBeNull();
			expect(await ws.commit("anvil: work")).toBe(true);
			const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws.cwd, encoding: "utf8" }).trim();
			expect(await ws.committedHead()).toBe(head);
			expect(head).not.toBe(seeded);
		} finally {
			await ws.cleanup();
		}
	});

	it("forks from an explicit base ref regardless of the main tree's checked-out branch", async () => {
		// Simulate a concurrent session that has the main tree on a feature branch.
		git(["branch", "feature"]);
		git(["checkout", "feature"]);
		await writeFile(join(repoRoot, "feature.txt"), "feature work\n");
		git(["add", "feature.txt"]);
		git(["commit", "-m", "feature commit"]);
		const mainSha = execFileSync("git", ["rev-parse", "main"], { cwd: repoRoot }).toString().trim();

		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b9", baseRef: "main" });
		try {
			const head = await ws.exec("git rev-parse HEAD");
			expect(head.stdout.trim()).toBe(mainSha); // forked from main, not the checked-out feature branch
			expect(await ws.exists("feature.txt")).toBe(false);
		} finally {
			await ws.cleanup();
		}
	});

	it("bypasses project pre-commit hooks for its own commits (--no-verify)", async () => {
		// A pre-commit hook that always fails -- linked worktrees share the main
		// repo's hooks, so this fires for commits made in the worktree too.
		const hooksDir = join(repoRoot, ".git", "hooks");
		await mkdir(hooksDir, { recursive: true });
		await writeFile(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		await writeFile(join(repoRoot, "contract2.test.ts"), "ok\n");
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b10", contractFiles: ["contract2.test.ts"] });
		try {
			// the seed commit succeeded despite the failing hook (else assertContract throws/diffs)
			expect(await ws.assertContract()).toBeNull();
			await writeFile(join(ws.cwd, "work.txt"), "agent work\n");
			expect(await ws.commit("anvil: capture")).toBe(true);
		} finally {
			await ws.cleanup();
		}
	});

	it("assertContract is a no-op when no contract was seeded", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b8" });
		try {
			expect(await ws.assertContract()).toBeNull();
		} finally {
			await ws.cleanup();
		}
	});

	it("voids the run when the agent edits outside --scope, allows in-scope edits", async () => {
		await mkdir(join(repoRoot, "src"), { recursive: true });
		await writeFile(join(repoRoot, "src", "a.ts"), "export const a = 1;\n");
		await writeFile(join(repoRoot, "README.md"), "# repo\n");
		git(["add", "-A"]);
		git(["commit", "-m", "seed src"]);
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b11", scopeGlobs: ["src/**"] });
		try {
			// no changes yet -> in scope (null)
			expect(await ws.assertScope()).toBeNull();

			// modify an in-scope tracked file + add a new in-scope file -> still null
			await writeFile(join(ws.cwd, "src", "a.ts"), "export const a = 2;\n");
			await writeFile(join(ws.cwd, "src", "b.ts"), "export const b = 3;\n");
			expect(await ws.assertScope()).toBeNull();

			// touch a file outside scope -> a violation naming it
			await writeFile(join(ws.cwd, "README.md"), "# repo edited\n");
			const violation = await ws.assertScope();
			expect(violation?.outside).toEqual(["README.md"]);
		} finally {
			await ws.cleanup();
		}
	});

	it("counts files the agent committed itself against --scope (#72)", async () => {
		await mkdir(join(repoRoot, "src"), { recursive: true });
		await writeFile(join(repoRoot, "src", "a.ts"), "export const a = 1;\n");
		await writeFile(join(repoRoot, "README.md"), "# repo\n");
		git(["add", "-A"]);
		git(["commit", "-m", "seed src"]);
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b11b", scopeGlobs: ["src/**"] });
		try {
			// an in-scope edit the agent commits -> still in scope
			await writeFile(join(ws.cwd, "src", "a.ts"), "export const a = 2;\n");
			execFileSync("git", ["commit", "-am", "agent: in scope"], { cwd: ws.cwd, stdio: "pipe" });
			expect(await ws.assertScope()).toBeNull();

			// an out-of-scope edit the agent commits leaves a clean tree, and is still a violation
			await writeFile(join(ws.cwd, "README.md"), "# repo edited\n");
			execFileSync("git", ["commit", "-am", "agent: out of scope"], { cwd: ws.cwd, stdio: "pipe" });
			expect((await ws.exec("git status --porcelain")).stdout.trim()).toBe("");
			expect((await ws.assertScope())?.outside).toEqual(["README.md"]);
		} finally {
			await ws.cleanup();
		}
	});

	it("matches committed paths with spaces and non-ASCII names against --scope exactly", async () => {
		await mkdir(join(repoRoot, "src"), { recursive: true });
		await writeFile(join(repoRoot, "src", "a.ts"), "export const a = 1;\n");
		git(["add", "-A"]);
		git(["commit", "-m", "seed src"]);
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b11c", scopeGlobs: ["src/**"] });
		try {
			// in scope, committed and untracked: neither name may read as outside
			await writeFile(join(ws.cwd, "src", "caf\u00e9 notes.ts"), "export const c = 1;\n");
			execFileSync("git", ["add", "-A"], { cwd: ws.cwd, stdio: "pipe" });
			execFileSync("git", ["commit", "-m", "agent: in scope"], { cwd: ws.cwd, stdio: "pipe" });
			await writeFile(join(ws.cwd, "src", "na\u00efve file.ts"), "export const n = 1;\n");
			expect(await ws.assertScope()).toBeNull();

			// out of scope: named exactly, committed or untracked
			await writeFile(join(ws.cwd, "r\u00e9sum\u00e9 draft.md"), "x\n");
			execFileSync("git", ["add", "-A"], { cwd: ws.cwd, stdio: "pipe" });
			execFileSync("git", ["commit", "-m", "agent: out of scope"], { cwd: ws.cwd, stdio: "pipe" });
			await writeFile(join(ws.cwd, "top level \u00fc.md"), "x\n");
			const violation = await ws.assertScope();
			expect(violation?.outside.sort()).toEqual(["r\u00e9sum\u00e9 draft.md", "top level \u00fc.md"]);
			expect(violation?.note).toBeUndefined();
		} finally {
			await ws.cleanup();
		}
	});

	it("notes a merge when the agent merged other commits into a scoped worktree", async () => {
		await mkdir(join(repoRoot, "src"), { recursive: true });
		await writeFile(join(repoRoot, "src", "a.ts"), "export const a = 1;\n");
		git(["add", "-A"]);
		git(["commit", "-m", "seed src"]);
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b11d", scopeGlobs: ["src/**"] });
		try {
			// main moves on after the fork; the agent merges it in
			await writeFile(join(repoRoot, "UPSTREAM.md"), "new upstream file\n");
			git(["add", "-A"]);
			git(["commit", "-m", "upstream change"]);
			await writeFile(join(ws.cwd, "src", "a.ts"), "export const a = 2;\n");
			execFileSync("git", ["commit", "-am", "agent: work"], { cwd: ws.cwd, stdio: "pipe" });
			execFileSync("git", ["merge", "--no-edit", "main"], { cwd: ws.cwd, stdio: "pipe" });
			const violation = await ws.assertScope();
			expect(violation?.outside).toEqual(["UPSTREAM.md"]);
			expect(violation?.note).toContain("merged other commits");
		} finally {
			await ws.cleanup();
		}
	});

	it("fails closed when git cannot list the changes in a scoped worktree", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b11e", scopeGlobs: ["src/**"] });
		try {
			// The agent has a shell: it can break the worktree's link to the repo.
			await rm(join(ws.cwd, ".git"));
			const violation = await ws.assertScope();
			expect(violation).not.toBeNull();
			expect(violation?.outside).toEqual([]);
			expect(violation?.note).toContain("git diff failed");
			// and no commit is named for a worktree git cannot read
			expect(await ws.committedHead()).toBeNull();
		} finally {
			await ws.cleanup();
		}
	});

	it("tells the agent its rules: git use always, the frozen files and the scope when set", async () => {
		await writeFile(join(repoRoot, "contract.test.ts"), "ok\n");
		const plain = await WorktreeWorkspace.create({ repoRoot, branch: "b13" });
		const fenced = await WorktreeWorkspace.create({
			repoRoot,
			branch: "b14",
			contractFiles: ["contract.test.ts"],
			scopeGlobs: ["src/**", "test/**"],
		});
		try {
			// No guards: only the git rule (anvil commits; no merge or rebase).
			expect(plain.agentRules).toHaveLength(1);
			expect(plain.agentRules[0]).toContain("Do not merge, rebase");

			// Each guard adds one rule that names its files or globs and says a violation voids the run.
			expect(fenced.agentRules).toHaveLength(3);
			expect(fenced.agentRules[1]).toContain("`contract.test.ts`");
			expect(fenced.agentRules[1]).toContain("the run is void");
			expect(fenced.agentRules[2]).toContain("`src/**`, `test/**`");
			expect(fenced.agentRules[2]).toContain("the run is void");
			// Side effects of commands (a lockfile, a generated file) void the run like an edit does.
			expect(fenced.agentRules[2]).toContain("Files that your commands create or change count too");
		} finally {
			await plain.cleanup();
			await fenced.cleanup();
		}
	});

	it("assertScope is a no-op when no scope was set", async () => {
		const ws = await WorktreeWorkspace.create({ repoRoot, branch: "b12" });
		try {
			await writeFile(join(ws.cwd, "anything.txt"), "x\n");
			expect(await ws.assertScope()).toBeNull();
		} finally {
			await ws.cleanup();
		}
	});
});

describe("matchesGlob", () => {
	it("spans path segments with **, stays within a segment with *", () => {
		expect(matchesGlob("src/**", "src/a/b/route.ts")).toBe(true);
		expect(matchesGlob("src/**", "src/route.ts")).toBe(true);
		expect(matchesGlob("src/**", "lib/route.ts")).toBe(false);
		expect(matchesGlob("apps/x/**/route.ts", "apps/x/a/route.ts")).toBe(true);
		expect(matchesGlob("apps/x/**/route.ts", "apps/x/route.ts")).toBe(true);
		expect(matchesGlob("apps/x/**/route.ts", "apps/x/a/page.ts")).toBe(false);
		expect(matchesGlob("src/*.ts", "src/a.ts")).toBe(true);
		expect(matchesGlob("src/*.ts", "src/a/b.ts")).toBe(false);
		expect(matchesGlob("src/a.ts", "src/a.ts")).toBe(true);
		expect(matchesGlob("src/a.ts", "src/a.tsx")).toBe(false);
	});
});

describe("installCommand", () => {
	it("maps each package manager to its install command", () => {
		expect(installCommand("pnpm")).toBe("pnpm install --prefer-offline");
		expect(installCommand("bun")).toBe("bun install");
		expect(installCommand("yarn")).toBe("yarn install");
		expect(installCommand("npm")).toBe("npm install");
	});
});
