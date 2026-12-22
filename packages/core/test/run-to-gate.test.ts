import { describe, expect, it } from "vitest";
import { classifyDispatch, runToGate as runToGateEngine } from "../src/run-to-gate.ts";
import type { Agent, Gate, GateResult, ModelEffort, RunRecord, StatePersister, Workspace } from "../src/types.ts";

function runToGate(
	outcome: Parameters<typeof runToGateEngine>[0],
	deps: Parameters<typeof runToGateEngine>[1],
	options: Parameters<typeof runToGateEngine>[2] = {},
) {
	return runToGateEngine(outcome, deps, { baseline: false, ...options });
}

function fakeWorkspace(): Workspace & { committed: string[] } {
	const committed: string[] = [];
	return {
		cwd: "/tmp/anvil-fake",
		committed,
		async exec() {
			return { stdout: "", stderr: "", exitCode: 0 };
		},
		async readText() {
			return null;
		},
		async exists() {
			return false;
		},
		async commit(message: string) {
			committed.push(message);
			return true;
		},
		async cleanup() {},
	};
}

function recordingPersister(): StatePersister & { states: string[] } {
	const states: string[] = [];
	return {
		states,
		async save(r: RunRecord) {
			states.push(r.state);
		},
	};
}

const passingGate: Gate = {
	async verify(): Promise<GateResult> {
		return { passed: true, errors: "", commands: [] };
	},
};

/** A command result stub, just enough for the gate-provenance assertions. */
function cmd(c: string, passed: boolean): GateResult["commands"][number] {
	return { cmd: c, passed, output: "", durationMs: 1 };
}

describe("runToGate", () => {
	it("voids an inconclusive baseline before dispatch and persists the reason", async () => {
		let dispatches = 0;
		const gate: Gate = {
			async verify() {
				return { passed: false, inconclusive: true, errors: "harness crash", commands: [cmd("gate.sh", false)] };
			},
		};
		const agent: Agent = {
			async dispatch() {
				dispatches++;
				return { text: "unexpected" };
			},
		};
		const ws = fakeWorkspace();
		const records: RunRecord[] = [];
		const persist: StatePersister = {
			async save(record) {
				records.push(record);
			},
		};
		const result = await runToGateEngine(
			{ id: "baseline-crash", prompt: "p" },
			{ agent, workspace: ws, gate, persist },
			{ maxReverifies: 1 },
		);
		expect(dispatches).toBe(0);
		expect(result).toMatchObject({ passed: false, attempts: 0, timeline: [] });
		expect(result.errors).toContain("anvil: gate is inconclusive on the fork SHA before any work; the run is void.");
		expect(result.errors).toContain("harness crash");
		expect(records.at(-1)).toMatchObject({ state: "failed", errors: result.errors, usage: undefined, attempts: [] });
		expect(ws.committed).toEqual([]);
	});

	it("re-verifies a transient baseline inconclusive at the base rung before dispatch", async () => {
		let verifies = 0;
		const configs: ModelEffort[] = [];
		const gate: Gate = {
			async verify() {
				verifies++;
				if (verifies === 1) return { passed: false, inconclusive: true, errors: "flake", commands: [] };
				if (verifies === 2) return { passed: false, errors: "red baseline", commands: [] };
				return { passed: true, errors: "", commands: [] };
			},
		};
		const agent: Agent = {
			async dispatch({ config }) {
				configs.push(config);
				return { text: "done" };
			},
		};
		const result = await runToGateEngine(
			{ id: "baseline-clears", prompt: "p", base: { model: "luna", effort: "low" } },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
		);
		expect(result.passed).toBe(true);
		expect(result.baseline).toBe("red");
		expect(verifies).toBe(3); // two baseline checks plus the normal post-dispatch verification
		expect(configs[0]).toEqual({ model: "luna", effort: "low" });
	});

	it("records a green baseline, proceeds to dispatch, and commits on pass", async () => {
		let dispatches = 0;
		let verifies = 0;
		const gate: Gate = {
			async verify() {
				verifies++;
				return { passed: true, errors: "", commands: [] };
			},
		};
		const ws = fakeWorkspace();
		const result = await runToGateEngine(
			{ id: "baseline-green", prompt: "add a check" },
			{
				agent: {
					async dispatch() {
						dispatches++;
						return { text: "done" };
					},
				},
				workspace: ws,
				gate,
				persist: recordingPersister(),
			},
		);
		expect(result).toMatchObject({ passed: true, baseline: "green", attempts: 1 });
		expect(dispatches).toBe(1);
		expect(verifies).toBe(2);
		expect(ws.committed).toEqual(["anvil: baseline-green"]);
	});

	it("records a red baseline and proceeds", async () => {
		let verifies = 0;
		const result = await runToGateEngine(
			{ id: "baseline-red", prompt: "fix it" },
			{
				agent: {
					async dispatch() {
						return { text: "done" };
					},
				},
				workspace: fakeWorkspace(),
				gate: {
					async verify() {
						verifies++;
						return { passed: false, errors: "red", commands: [] };
					},
				},
				persist: recordingPersister(),
			},
			{ maxAttempts: 1 },
		);
		expect(result.baseline).toBe("red");
		expect(verifies).toBe(2);
	});

	it("does not rerun baseline when resuming a non-terminal record", async () => {
		let verifies = 0;
		const prev: RunRecord = {
			outcomeId: "resume-baseline",
			state: "retrying",
			attempt: 0,
			maxAttempts: 2,
			config: { model: "sonnet", effort: "high" },
			attempts: [],
			updatedAt: "now",
		};
		const persist: StatePersister = {
			async save() {},
			async load() {
				return prev;
			},
		};
		await runToGateEngine(
			{ id: prev.outcomeId, prompt: "p" },
			{
				agent: {
					async dispatch() {
						return { text: "done" };
					},
				},
				workspace: fakeWorkspace(),
				gate: {
					async verify() {
						verifies++;
						return { passed: true, errors: "", commands: [] };
					},
				},
				persist,
			},
			{ resume: true, maxAttempts: 2 },
		);
		expect(verifies).toBe(1);
	});
	it("passes on the first attempt when the gate is green, and commits", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done" };
			},
		};
		const ws = fakeWorkspace();
		const persist = recordingPersister();

		const res = await runToGate(
			{ id: "t1", prompt: "do the thing" },
			{ agent, workspace: ws, gate: passingGate, persist },
		);

		expect(res.passed).toBe(true);
		expect(res.attempts).toBe(1);
		expect(ws.committed).toEqual(["anvil: t1"]);
		expect(persist.states).toEqual(["running", "verifying", "passed"]);
	});

	it("surfaces the gate's command provenance on the result, on pass and on give-up", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done" };
			},
		};
		const greenGate: Gate = {
			async verify(): Promise<GateResult> {
				return { passed: true, errors: "", commands: [cmd("tsc --noEmit", true), cmd("pnpm test:unit", true)] };
			},
		};
		const pass = await runToGate(
			{ id: "prov-pass", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate: greenGate, persist: recordingPersister() },
		);
		expect(pass.gateCommands).toEqual(["tsc --noEmit", "pnpm test:unit"]);

		const redGate: Gate = {
			async verify(): Promise<GateResult> {
				return { passed: false, errors: "boom", commands: [cmd("tsc --noEmit", false)] };
			},
		};
		const fail = await runToGate(
			{ id: "prov-fail", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate: redGate, persist: recordingPersister() },
			{ maxAttempts: 1 },
		);
		expect(fail.passed).toBe(false);
		expect(fail.gateCommands).toEqual(["tsc --noEmit"]); // the last verify's commands, even on give-up
	});

	it("omits gateCommands when a guard voids the run before the gate ever runs", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		const frozenWs: Workspace = {
			...fakeWorkspace(),
			async assertContract() {
				return { path: "contract.test.ts", diff: "-x\n+y" };
			},
		};
		const res = await runToGate(
			{ id: "prov-void", prompt: "p" },
			{ agent, workspace: frozenWs, gate: passingGate, persist: recordingPersister() },
		);
		expect(res.passed).toBe(false);
		expect(res.gateCommands).toBeUndefined(); // the gate never ran -- no provenance to report
	});

	it("appends the workspace's rules to the first prompt and to every retry prompt", async () => {
		const prompts: string[] = [];
		const agent: Agent = {
			async dispatch(d) {
				prompts.push(d.prompt);
				return { text: "attempt", sessionId: "s1" };
			},
		};
		let verifyCalls = 0;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return verifyCalls < 2
					? { passed: false, errors: "boom", commands: [] }
					: { passed: true, errors: "", commands: [] };
			},
		};
		const ws: Workspace = {
			...fakeWorkspace(),
			agentRules: ["Change only paths that match: `src/**`.", "Do not merge."],
		};
		const res = await runToGate(
			{ id: "rules", prompt: "do the work" },
			{ agent, workspace: ws, gate, persist: recordingPersister() },
		);
		expect(res.passed).toBe(true);
		expect(prompts).toHaveLength(2);
		const rules = "\n\n## Workspace rules\n\n- Change only paths that match: `src/**`.\n- Do not merge.";
		expect(prompts[0]).toBe(`do the work${rules}`); // the outcome text is untouched, the rules follow it
		expect(prompts[1]).toContain("boom"); // the retry prompt, with the gate errors...
		expect(prompts[1].endsWith(rules)).toBe(true); // ...and the same rules, once
		expect(prompts[1].split("## Workspace rules")).toHaveLength(2);
	});

	it("leaves the prompt as is when the workspace states no rules", async () => {
		const prompts: string[] = [];
		const agent: Agent = {
			async dispatch(d) {
				prompts.push(d.prompt);
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		await runToGate(
			{ id: "no-rules", prompt: "do the work" },
			{ agent, workspace: fakeWorkspace(), gate: passingGate, persist: recordingPersister() },
		);
		expect(prompts).toEqual(["do the work"]);
	});

	it("binds a pass to the fork SHA and the commit the gate passed, on the result and the record", async () => {
		const records: RunRecord[] = [];
		const persist: StatePersister = {
			async save(r) {
				records.push(r);
			},
		};
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		const base = fakeWorkspace();
		const ws: Workspace = {
			...base,
			forkSha: "f".repeat(40),
			// HEAD moves only when the run commits, so the SHA read after the pass is the judged one.
			async committedHead() {
				return base.committed.length > 0 ? "c".repeat(40) : "f".repeat(40);
			},
		};
		const pass = await runToGate({ id: "bind", prompt: "p" }, { agent, workspace: ws, gate: passingGate, persist });
		expect(pass.passed).toBe(true);
		expect(pass.commit).toBe("c".repeat(40));
		expect(records.every((r) => r.forkSha === "f".repeat(40))).toBe(true);
		expect(records.at(-1)).toMatchObject({ state: "passed", commit: "c".repeat(40) });
		expect(records.filter((r) => r.state !== "passed").every((r) => r.commit === undefined)).toBe(true);

		// A failed run names no commit: nothing passed the gate.
		const failingGate: Gate = {
			async verify(): Promise<GateResult> {
				return { passed: false, errors: "boom", commands: [] };
			},
		};
		const fail = await runToGate(
			{ id: "bind-fail", prompt: "p" },
			{ agent, workspace: ws, gate: failingGate, persist: recordingPersister() },
			{ maxAttempts: 1 },
		);
		expect(fail.passed).toBe(false);
		expect(fail.commit).toBeUndefined();

		// A commit step that left work uncommitted names no commit: the pass stands,
		// but the result must not point at a commit that lacks the work.
		const dirty: Workspace = {
			...fakeWorkspace(),
			forkSha: "f".repeat(40),
			async commit() {
				return false;
			},
			async committedHead() {
				return null;
			},
		};
		const uncommitted = await runToGate(
			{ id: "bind-dirty", prompt: "p" },
			{ agent, workspace: dirty, gate: passingGate, persist: recordingPersister() },
		);
		expect(uncommitted.passed).toBe(true);
		expect(uncommitted.commit).toBeUndefined();

		// A workspace that cannot name commits (a fake, a non-git backend) still passes.
		const plain = await runToGate(
			{ id: "bind-plain", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate: passingGate, persist: recordingPersister() },
		);
		expect(plain.passed).toBe(true);
		expect(plain.commit).toBeUndefined();
	});

	it("loops, escalates model AND effort, and feeds errors back until the gate goes green", async () => {
		const seenConfigs: ModelEffort[] = [];
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch(d) {
				seenConfigs.push(d.config);
				return { text: "attempt", sessionId: "s1" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return verifyCalls < 3
					? { passed: false, errors: `boom ${verifyCalls}`, commands: [] }
					: { passed: true, errors: "", commands: [] };
			},
		};

		const res = await runToGate(
			{ id: "t2", prompt: "fix it", base: { model: "sonnet", effort: "low" } },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
		);

		expect(res.passed).toBe(true);
		expect(res.attempts).toBe(3);
		// Monotonic strengthening of BOTH dimensions, not just the model.
		expect(seenConfigs).toEqual([
			{ model: "sonnet", effort: "low" },
			{ model: "sonnet", effort: "high" },
			{ model: "fable", effort: "high" },
		]);
		expect(res.finalConfig).toEqual({ model: "fable", effort: "high" });
	});

	it("threads the recorded run id and a 1-based, climbing attempt number to each dispatch", async () => {
		const seen: { runId?: string; attempt?: number }[] = [];
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch(d) {
				seen.push({ runId: d.runId, attempt: d.attempt });
				return { text: "attempt" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return verifyCalls < 3
					? { passed: false, errors: `boom ${verifyCalls}`, commands: [] }
					: { passed: true, errors: "", commands: [] };
			},
		};

		const res = await runToGate(
			{ id: "run-42", prompt: "fix it" },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
		);

		expect(res.passed).toBe(true);
		// The recorded run id (Outcome.id) is stable across attempts; the attempt
		// number is 1-based and climbs one per retry -- what ANVIL_RUN_ID/ANVIL_ATTEMPT
		// resolve to in the bash tool's environment (see pi-agent.ts / tools.ts).
		expect(seen).toEqual([
			{ runId: "run-42", attempt: 1 },
			{ runId: "run-42", attempt: 2 },
			{ runId: "run-42", attempt: 3 },
		]);
	});

	it("persists options.pid on every record when given, and omits it otherwise (#41)", async () => {
		const records: RunRecord[] = [];
		const persist: StatePersister = {
			async save(r: RunRecord) {
				records.push(r);
			},
		};
		const agent: Agent = {
			async dispatch() {
				return { text: "done" };
			},
		};

		await runToGate(
			{ id: "with-pid", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate: passingGate, persist },
			{
				pid: 4242,
			},
		);
		expect(records.length).toBeGreaterThan(0);
		expect(records.every((r) => r.pid === 4242)).toBe(true);

		records.length = 0;
		await runToGate({ id: "no-pid", prompt: "p" }, { agent, workspace: fakeWorkspace(), gate: passingGate, persist });
		expect(records.every((r) => r.pid === undefined)).toBe(true);
	});

	it("feeds the gate's error text into the retry prompt (root-cause feedback)", async () => {
		const prompts: string[] = [];
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch(d) {
				prompts.push(d.prompt);
				return { text: "x" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return verifyCalls === 1
					? { passed: false, errors: "AssertionError: expected 1 to equal 2", commands: [] }
					: { passed: true, errors: "", commands: [] };
			},
		};

		await runToGate(
			{ id: "fb", prompt: "make the test pass" },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
		);

		// Attempt 0 dispatched the original prompt verbatim; attempt 1's prompt
		// embeds the failure feedback so the agent has concrete output to fix.
		expect(prompts[0]).toBe("make the test pass");
		expect(prompts[1]).toContain("Verification attempt 1");
		expect(prompts[1]).toContain("AssertionError: expected 1 to equal 2");
		expect(prompts[1]).toContain("make the test pass"); // the outcome is preserved in the retry prompt
	});

	it("pins model/effort across attempts when given a passthrough escalator (no-escalate)", async () => {
		const seenConfigs: ModelEffort[] = [];
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch(d) {
				seenConfigs.push(d.config);
				return { text: "x" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return verifyCalls < 3
					? { passed: false, errors: "still red", commands: [] }
					: { passed: true, errors: "", commands: [] };
			},
		};

		const res = await runToGate(
			{ id: "pin", prompt: "p", base: { model: "sonnet", effort: "low" } },
			// A passthrough escalator ignores the attempt index -> the config never climbs.
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister(), escalate: (b) => b },
		);

		expect(res.passed).toBe(true);
		expect(res.attempts).toBe(3);
		for (const c of seenConfigs) {
			expect(c).toEqual({ model: "sonnet", effort: "low" });
		}
	});

	it("gives up after maxAttempts and returns the last gate errors", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "x" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				return { passed: false, errors: "still broken", commands: [] };
			},
		};

		const res = await runToGate(
			{ id: "t3", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
			{ maxAttempts: 2 },
		);

		expect(res.passed).toBe(false);
		expect(res.attempts).toBe(2);
		expect(res.errors).toBe("still broken");
	});

	it("re-verifies an inconclusive gate in place: same attempt, same rung, no re-dispatch (#46)", async () => {
		const prompts: string[] = [];
		const configs: ModelEffort[] = [];
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch(d) {
				prompts.push(d.prompt);
				configs.push(d.config);
				return { text: "x" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				if (verifyCalls <= 2) return { passed: false, errors: "flake", commands: [], inconclusive: true };
				return { passed: true, errors: "", commands: [cmd("npm test", true)] };
			},
		};
		const ws = fakeWorkspace();
		const persist = recordingPersister();

		const res = await runToGate(
			{ id: "t4", prompt: "ORIGINAL", base: { model: "luna", effort: "high" } },
			{ agent, workspace: ws, gate, persist },
		);

		expect(res.passed).toBe(true);
		// Two flakes cost two extra gate runs and nothing else: one dispatch, at the
		// base rung, attempt 0. The flake is the gate's problem, not the model's.
		expect(verifyCalls).toBe(3);
		expect(prompts).toEqual(["ORIGINAL"]);
		expect(configs).toEqual([{ model: "luna", effort: "high" }]);
		expect(res.attempts).toBe(1);
		expect(res.finalConfig).toEqual({ model: "luna", effort: "high" });
		expect(res.timeline).toHaveLength(1);
		expect(ws.committed).toEqual(["anvil: t4"]);
		// Each re-verify is persisted as its own `verifying` transition (resumable).
		expect(persist.states.filter((s) => s === "verifying")).toHaveLength(3);
	});

	it("voids a run whose gate stays inconclusive past the re-verify budget, without escalating (#46)", async () => {
		let dispatches = 0;
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch() {
				dispatches++;
				return { text: "x" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return {
					passed: false,
					errors: "verifier crashed",
					commands: [cmd("bash gate.sh", false)],
					inconclusive: true,
				};
			},
		};
		const ws = fakeWorkspace();
		const persist = recordingPersister();

		const res = await runToGate(
			{ id: "t4b", prompt: "p", base: { model: "luna", effort: "high" } },
			{ agent, workspace: ws, gate, persist },
			{ maxAttempts: 3 },
		);

		expect(res.passed).toBe(false);
		// Default budget: the first verify plus DEFAULT_MAX_REVERIFIES re-runs.
		expect(verifyCalls).toBe(3);
		// The strong tier was never paid for: a gate that cannot judge is not a model failure.
		expect(dispatches).toBe(1);
		expect(res.attempts).toBe(1);
		expect(res.finalConfig).toEqual({ model: "luna", effort: "high" });
		expect(res.errors).toContain("gate inconclusive after 3 verification run(s)");
		expect(res.errors).toContain("verifier crashed");
		expect(res.gateCommands).toEqual(["bash gate.sh"]);
		expect(res.timeline).toHaveLength(1);
		expect(res.timeline[0].verdict).toBe("void");
		expect(ws.committed).toEqual([]);
		expect(persist.states.at(-1)).toBe("failed");
	});

	it("honors maxReverifies, including zero (an inconclusive gate voids immediately)", async () => {
		let verifyCalls = 0;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return { passed: false, errors: "flake", commands: [], inconclusive: true };
			},
		};
		const agent: Agent = {
			async dispatch() {
				return { text: "x" };
			},
		};

		const res = await runToGate(
			{ id: "t4c", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
			{ maxReverifies: 0 },
		);

		expect(res.passed).toBe(false);
		expect(verifyCalls).toBe(1);
		expect(res.errors).toContain("after 1 verification run(s)");
	});

	it("a re-verify that settles into a clean failure feeds the errors back and escalates as usual", async () => {
		const prompts: string[] = [];
		const configs: ModelEffort[] = [];
		let verifyCalls = 0;
		const agent: Agent = {
			async dispatch(d) {
				prompts.push(d.prompt);
				configs.push(d.config);
				return { text: "x" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				if (verifyCalls === 1) return { passed: false, errors: "flake", commands: [], inconclusive: true };
				if (verifyCalls === 2) return { passed: false, errors: "REAL FAILURE", commands: [] };
				return { passed: true, errors: "", commands: [] };
			},
		};

		const res = await runToGate(
			{ id: "t4d", prompt: "ORIGINAL", base: { model: "luna", effort: "high" } },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
		);

		expect(res.passed).toBe(true);
		expect(res.attempts).toBe(2);
		// The flake left no trace in the feedback; the real failure did.
		expect(prompts[0]).toBe("ORIGINAL");
		expect(prompts[1]).toContain("REAL FAILURE");
		expect(prompts[1]).not.toContain("flake");
		// One rung climbed, for the real failure only.
		expect(configs).toEqual([
			{ model: "luna", effort: "high" },
			{ model: "luna", effort: "xhigh" },
		]);
	});

	it("treats an empty no-cost dispatch as a non-pass (#19 false-pass guard), not a silent pass", async () => {
		let n = 0;
		const agent: Agent = {
			async dispatch() {
				n++;
				return n === 1
					? { text: "", usage: { input: 0, output: 0, cacheRead: 0 } }
					: { text: "done", usage: { input: 10, output: 5, cacheRead: 0 } };
			},
		};
		const ws = fakeWorkspace();

		// passingGate would commit on attempt 0 if the empty turn reached it.
		const res = await runToGate(
			{ id: "g1", prompt: "p" },
			{ agent, workspace: ws, gate: passingGate, persist: recordingPersister() },
		);

		expect(res.passed).toBe(true);
		expect(res.attempts).toBe(2); // attempt 0 guarded; the pass came on the real attempt 1
		expect(ws.committed).toEqual(["anvil: g1"]); // exactly one commit, on the real turn
	});

	it("treats API-error result text as a non-pass, not a verified success", async () => {
		let verifyCalls = 0;
		let n = 0;
		const agent: Agent = {
			async dispatch() {
				n++;
				return n === 1 ? { text: "API Error: 503 overloaded_error" } : { text: "done" };
			},
		};
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				return { passed: true, errors: "", commands: [] };
			},
		};

		const res = await runToGate(
			{ id: "g2", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate, persist: recordingPersister() },
		);

		expect(res.passed).toBe(true);
		expect(res.attempts).toBe(2);
		expect(verifyCalls).toBe(1); // the gate ran only for the real turn, not the API-error turn
	});

	it("voids the run terminally when the agent modifies the contract (hard freeze)", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		let verified = false;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verified = true;
				return { passed: true, errors: "", commands: [] };
			},
		};
		const ws = fakeWorkspace();
		const frozenWs: Workspace = {
			...ws,
			async assertContract() {
				return { path: "contract.test.ts", diff: "-  expect(true).toBe(true)\n+  expect(true).toBe(false)" };
			},
		};
		const persist = recordingPersister();

		const res = await runToGate({ id: "frozen", prompt: "do it" }, { agent, workspace: frozenWs, gate, persist });

		expect(res.passed).toBe(false);
		expect(res.attempts).toBe(1); // terminal on the first attempt -- never retried
		expect(res.errors).toContain("modified the contract");
		expect(verified).toBe(false); // the gate never ran
		expect(ws.committed).toEqual([]); // nothing committed
		expect(persist.states).toContain("failed");
	});

	it("voids the run terminally when the agent modifies a file outside --scope (blast radius)", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		let verified = false;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verified = true;
				return { passed: true, errors: "", commands: [] };
			},
		};
		const ws = fakeWorkspace();
		const scopedWs: Workspace = {
			...ws,
			async assertScope() {
				return { outside: ["lib/other-route.ts", "README.md"] };
			},
		};
		const persist = recordingPersister();

		const res = await runToGate({ id: "scoped", prompt: "do it" }, { agent, workspace: scopedWs, gate, persist });

		expect(res.passed).toBe(false);
		expect(res.attempts).toBe(1); // terminal on the first attempt -- never retried
		expect(res.errors).toContain("outside --scope");
		expect(res.errors).toContain("lib/other-route.ts");
		expect(verified).toBe(false); // the gate never ran
		expect(ws.committed).toEqual([]); // nothing committed
		expect(persist.states).toContain("failed");
	});

	it("voids when the scope guard cannot judge, and caps a long path list with its note", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		const run = (scope: { outside: string[]; note?: string }) => {
			const ws: Workspace = {
				...fakeWorkspace(),
				async assertScope() {
					return scope;
				},
			};
			return runToGate(
				{ id: "s", prompt: "p" },
				{ agent, workspace: ws, gate: passingGate, persist: recordingPersister() },
			);
		};

		// No paths and a note: git could not list the changes. That is a void, never a pass.
		const blind = await run({ outside: [], note: "git diff failed (exit 128): not a git repository" });
		expect(blind.passed).toBe(false);
		expect(blind.errors).toContain("could not read the changes");
		expect(blind.errors).toContain("not a git repository");

		// A merge puts many files outside the scope: the note explains, the list is capped.
		const many = Array.from({ length: 60 }, (_, i) => `upstream/file-${i}.ts`);
		const merged = await run({ outside: many, note: "The agent merged other commits into the worktree." });
		expect(merged.passed).toBe(false);
		expect(merged.errors).toContain("modified 60 file(s) outside --scope");
		expect(merged.errors).toContain("The agent merged other commits");
		expect(merged.errors).toContain("upstream/file-49.ts");
		expect(merged.errors).not.toContain("upstream/file-50.ts");
		expect(merged.errors).toContain("... and 10 more");
	});

	it("voids when the contract changes while the gate runs, after a green gate and before the commit", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		let gateRan = false;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				gateRan = true;
				return { passed: true, errors: "", commands: [cmd("npm test", true)] };
			},
		};
		const ws = fakeWorkspace();
		const lateEditWs: Workspace = {
			...ws,
			// Intact before the gate, changed once the gate has run.
			async assertContract() {
				return gateRan ? { path: "contract.test.ts", diff: "-x\n+y" } : null;
			},
		};
		const persist = recordingPersister();
		const res = await runToGate({ id: "late", prompt: "p" }, { agent, workspace: lateEditWs, gate, persist });
		expect(res.passed).toBe(false);
		expect(res.attempts).toBe(1); // terminal, never retried
		expect(res.errors).toContain("changed while the gate ran");
		expect(res.gateCommands).toEqual(["npm test"]); // the gate did run
		expect(res.commit).toBeUndefined();
		expect(ws.committed).toEqual([]); // nothing committed
		expect(persist.states.at(-1)).toBe("failed");
	});
});

describe("attempts[] per-attempt history (#12 Tier 3)", () => {
	it("records verdicts retrying, retrying, passed across a 3-attempt run, with cumulative usage", async () => {
		let n = 0;
		const usages = [
			{ input: 10, output: 5, cacheRead: 1 },
			{ input: 20, output: 8, cacheRead: 2 },
			{ input: 30, output: 12, cacheRead: 3 },
		];
		const agent: Agent = {
			async dispatch() {
				const usage = usages[n++];
				return { text: `attempt ${n}`, usage };
			},
		};
		let verifyCalls = 0;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				if (verifyCalls < 3) return { passed: false, errors: `still broken ${verifyCalls}`, commands: [] };
				return { passed: true, errors: "", commands: [] };
			},
		};
		const persist = recordingPersister();

		const res = await runToGate({ id: "tl1", prompt: "p" }, { agent, workspace: fakeWorkspace(), gate, persist });

		expect(res.passed).toBe(true);
		expect(res.timeline).toHaveLength(3);
		expect(res.timeline.map((a) => a.verdict)).toEqual(["retrying", "retrying", "passed"]);
		expect(res.timeline.map((a) => a.attempt)).toEqual([0, 1, 2]);
		expect(res.timeline.map((a) => a.usage)).toEqual(usages);
		expect(res.timeline.every((a) => a.startedAt && a.endedAt)).toBe(true);
		expect(res.timeline[0].errors).toBe("still broken 1");
		expect(res.timeline[1].errors).toBe("still broken 2");
		expect(res.timeline[2].errors).toBeUndefined();
	});

	it("marks a contract/scope guard voided attempt as verdict 'void'", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		const ws = fakeWorkspace();
		const frozenWs: Workspace = {
			...ws,
			async assertContract() {
				return { path: "contract.test.ts", diff: "-x\n+y" };
			},
		};

		const res = await runToGate(
			{ id: "void1", prompt: "p" },
			{ agent, workspace: frozenWs, gate: passingGate, persist: recordingPersister() },
		);

		expect(res.timeline).toHaveLength(1);
		expect(res.timeline[0]).toMatchObject({ attempt: 0, verdict: "void" });
		expect(res.timeline[0].errors).toContain("modified the contract");
	});

	it("marks the false-pass guard's empty/provider-error turn as verdict 'dispatch-failed'", async () => {
		let n = 0;
		const agent: Agent = {
			async dispatch() {
				n++;
				return n === 1
					? { text: "", usage: { input: 0, output: 0, cacheRead: 0 } }
					: { text: "done", usage: { input: 10, output: 5, cacheRead: 0 } };
			},
		};

		const res = await runToGate(
			{ id: "dispatch1", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate: passingGate, persist: recordingPersister() },
		);

		expect(res.passed).toBe(true);
		expect(res.timeline).toHaveLength(2);
		expect(res.timeline[0]).toMatchObject({ attempt: 0, verdict: "dispatch-failed" });
		expect(res.timeline[1]).toMatchObject({ attempt: 1, verdict: "passed" });
	});

	it("RunRecord.usage persisted at each write is the cumulative sum across attempts so far (#12)", async () => {
		let n = 0;
		const usages = [
			{ input: 10, output: 5, cacheRead: 0 },
			{ input: 7, output: 3, cacheRead: 1 },
		];
		const agent: Agent = {
			async dispatch() {
				return { text: "x", usage: usages[n++] };
			},
		};
		let verifyCalls = 0;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				if (verifyCalls === 1) return { passed: false, errors: "nope", commands: [] };
				return { passed: true, errors: "", commands: [] };
			},
		};
		const records: RunRecord[] = [];
		const persist: StatePersister = {
			async save(r) {
				records.push(structuredClone(r));
			},
		};

		await runToGate({ id: "cum1", prompt: "p" }, { agent, workspace: fakeWorkspace(), gate, persist });

		const passedRecord = records.find((r) => r.state === "passed");
		expect(passedRecord?.usage).toEqual({ input: 17, output: 8, cacheRead: 1, cacheWrite: 0 });
	});

	it("lands per-attempt cost on AttemptRecord.usage and the cumulative sum on RunRecord.usage", async () => {
		let n = 0;
		const usages = [
			{ input: 10, output: 5, cacheRead: 0, cacheWrite: 4, cost: 0.125 },
			{ input: 7, output: 3, cacheRead: 1, cacheWrite: 0, cost: 0.5 },
		];
		const agent: Agent = {
			async dispatch() {
				return { text: "x", usage: usages[n++] };
			},
		};
		let verifyCalls = 0;
		const gate: Gate = {
			async verify(): Promise<GateResult> {
				verifyCalls++;
				if (verifyCalls === 1) return { passed: false, errors: "nope", commands: [] };
				return { passed: true, errors: "", commands: [] };
			},
		};
		const records: RunRecord[] = [];
		const persist: StatePersister = {
			async save(r) {
				records.push(structuredClone(r));
			},
		};

		const res = await runToGate({ id: "cost1", prompt: "p" }, { agent, workspace: fakeWorkspace(), gate, persist });

		const passedRecord = records.find((r) => r.state === "passed");
		expect(passedRecord?.attempts.map((a) => a.usage?.cost)).toEqual([0.125, 0.5]);
		expect(passedRecord?.usage).toEqual({ input: 17, output: 8, cacheRead: 1, cacheWrite: 4, cost: 0.625 });
		// The interim record after attempt 0 already carries that attempt's cost alone.
		const retrying = records.find((r) => r.state === "retrying");
		expect(retrying?.usage?.cost).toBe(0.125);
		// The result mirrors the record: timeline per attempt, cumulative usage on top.
		expect(res.timeline.map((a) => a.usage?.cost)).toEqual([0.125, 0.5]);
		expect(res.usage).toEqual(passedRecord?.usage);
	});

	it("keeps cumulative cost undefined (never 0) when no attempt priced its usage", async () => {
		const agent: Agent = {
			async dispatch() {
				return { text: "done", usage: { input: 1, output: 1, cacheRead: 0 } };
			},
		};
		const records: RunRecord[] = [];
		const persist: StatePersister = {
			async save(r) {
				records.push(structuredClone(r));
			},
		};

		const res = await runToGate(
			{ id: "nocost", prompt: "p" },
			{ agent, workspace: fakeWorkspace(), gate: passingGate, persist },
		);

		expect(res.usage).toEqual({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
		expect(res.usage?.cost).toBeUndefined();
		expect(records.find((r) => r.state === "passed")?.usage?.cost).toBeUndefined();
	});
});

describe("classifyDispatch", () => {
	it("flags empty text with zero tokens as 'empty' (the turn never ran)", () => {
		expect(classifyDispatch({ text: "  ", usage: { input: 0, output: 0, cacheRead: 0 } })).toBe("empty");
		expect(classifyDispatch({ text: "" })).toBe("empty");
	});

	it("flags result text that is itself a provider error as 'api-error'", () => {
		expect(classifyDispatch({ text: "API Error: overloaded_error" })).toBe("api-error");
		expect(classifyDispatch({ text: "503 Internal Server Error" })).toBe("api-error");
	});

	it("treats real output as 'ok', including a short non-empty answer with no usage reported", () => {
		expect(classifyDispatch({ text: "done" })).toBe("ok");
		expect(classifyDispatch({ text: "implemented sum", usage: { input: 10, output: 5, cacheRead: 0 } })).toBe("ok");
		const long = "I fixed the failing assertion and the tests pass now. ".repeat(8);
		expect(classifyDispatch({ text: long })).toBe("ok");
	});
});
