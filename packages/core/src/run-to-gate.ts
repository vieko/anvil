// ── The anvil spine ──────────────────────────────────────────
//
//   define outcome -> agent works -> deterministic gate -> loop
//
// This is the entire engine. Everything else (scheduler, isolation policy,
// spec generation) is a thin layer that calls this. The reliability of anvil
// is the reliability of this function plus the trustworthiness of the gate.

import { escalate as defaultEscalate } from "./escalation.ts";
import type {
	Agent,
	AgentResult,
	AttemptRecord,
	Effort,
	Escalator,
	Gate,
	ModelEffort,
	Outcome,
	RunRecord,
	RunState,
	StatePersister,
	TokenUsage,
	Workspace,
} from "./types.ts";

export interface RunToGateDeps {
	agent: Agent;
	workspace: Workspace;
	gate: Gate;
	persist: StatePersister;
	/** Escalation policy. Defaults to the cheap-base, climb-on-retry ladder. */
	escalate?: Escalator;
}

export interface RunToGateOptions {
	maxAttempts?: number;
	/**
	 * How many times an inconclusive gate is re-run in place (same attempt, same
	 * rung, no re-dispatch) before the run is voided as unjudgeable. Default
	 * {@link DEFAULT_MAX_REVERIFIES}. Bounds a permanently broken environment.
	 */
	maxReverifies?: number;
	/** Verify the untouched fork before dispatching the first attempt. Default true. */
	baseline?: boolean;
	signal?: AbortSignal;
	/**
	 * Resume a crashed/interrupted run from its last persisted record (requires
	 * `persist.load`). A terminal record (passed/failed) returns immediately; a
	 * non-terminal one continues from where it stopped, reusing the agent session
	 * and rebuilding the retry prompt. The caller must supply the same workspace.
	 */
	resume?: boolean;
	/**
	 * OS pid of the driving process, persisted so `status` can check liveness.
	 * Core never reads `process.pid`; the node surface supplies it.
	 */
	pid?: number;
}

export interface RunToGateResult {
	outcomeId: string;
	passed: boolean;
	baseline?: "red" | "green";
	attempts: number;
	finalConfig: ModelEffort;
	errors?: string;
	/**
	 * The command strings the gate ran on its final verify -- the *provenance* of
	 * the verdict, so a caller can tell what actually proved (or failed to prove)
	 * the outcome. Absent when the gate never ran: a guard-voided run (contract
	 * violation / out-of-scope edit) or a dispatch that never reached verification.
	 */
	gateCommands?: string[];
	/** The commit the gate passed, when the workspace can name it. Set only on a pass. */
	commit?: string;
	/** Per-attempt history for this run, oldest first (#12 Tier 3). Same array as {@link RunRecord.attempts}. */
	timeline: AttemptRecord[];
	/** Cumulative usage (tokens + cost) across the timeline; same sum as {@link RunRecord.usage}. */
	usage?: TokenUsage;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE: ModelEffort = { model: "sonnet", effort: "high" };
/**
 * Re-verifies granted to an inconclusive gate before the run is voided (#46).
 * Two is enough to clear a one-off flake; more just delays reporting a broken
 * gate, which no model attempt can fix.
 */
export const DEFAULT_MAX_REVERIFIES = 2;

/**
 * The effort level applied to a base that has a model but no explicit effort.
 * Normalised at the runToGate boundary so `--model opus` (no `--effort`) always
 * dispatches at high on attempt 0 — no more thinking-off-by-accident.
 */
export const DEFAULT_EFFORT: Effort = "high";

/**
 * Run one outcome to the gate.
 *
 * Reliability properties (all enforced by this function's shape):
 *  - `agent` / `workspace` / `gate` are injected -> the loop is fully testable
 *    with fakes; no real model, git, or filesystem in unit tests.
 *  - the gate is the SOLE authority on `passed` — the agent never votes on its
 *    own success.
 *  - state is persisted at EVERY transition -> the process can die and resume
 *    from the last record.
 *  - the loop ALWAYS terminates (attempt cap).
 *  - each retry climbs the escalation ladder (monotonic strengthening) and
 *    feeds the gate's errors back as the next outcome.
 *  - an inconclusive gate (flake/env) is re-verified in place: same attempt,
 *    same rung, no re-dispatch, no error feedback. It never consumes an
 *    attempt or climbs the ladder (#46). A gate still inconclusive after
 *    `maxReverifies` voids the run: an environment that cannot judge is not
 *    a model failure, and paying a stronger model to face it is waste.
 *
 * A2 refinements (tracked in docs/design.md): identical-error stall detection
 * to jump ladder rungs and a budget cap alongside the attempt cap.
 */
export async function runToGate(
	outcome: Outcome,
	deps: RunToGateDeps,
	options: RunToGateOptions = {},
): Promise<RunToGateResult> {
	const { agent, workspace, gate, persist } = deps;
	const escalate = deps.escalate ?? defaultEscalate;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const maxReverifies = Math.max(0, options.maxReverifies ?? DEFAULT_MAX_REVERIFIES);
	const rawBase: ModelEffort = outcome.base ?? DEFAULT_BASE;
	// Normalise: a base with a model but no effort gets DEFAULT_EFFORT so attempt 0
	// always reasons at a known level instead of dispatching thinking-off.
	const base: ModelEffort = rawBase.effort === undefined ? { ...rawBase, effort: DEFAULT_EFFORT } : rawBase;

	let prompt = outcome.prompt;
	let lastErrors: string | undefined;
	let sessionId: string | undefined;
	let gateCommands: string[] | undefined;
	// Per-attempt history (#12 Tier 3): one entry per dispatched attempt, appended
	// when the attempt starts and finalized (verdict + endedAt) at its terminal
	// transition. Rehydrated on resume (below) so a crash-resume keeps the prior
	// attempts instead of losing them the way the old overwriting record did.
	const attempts: AttemptRecord[] = [];

	const record = (
		state: RunState,
		attempt: number,
		config: ModelEffort,
		extra: Partial<RunRecord> = {},
	): Promise<void> =>
		persist.save({
			outcomeId: outcome.id,
			state,
			attempt,
			maxAttempts,
			config,
			sessionId,
			errors: lastErrors,
			branch: workspace.branch,
			forkSha: workspace.forkSha,
			pid: options.pid,
			gateTimeoutMs: gate.timeoutMs,
			updatedAt: new Date().toISOString(),
			// Cumulative across every attempt (#12): the sum of attempts[].usage, not
			// the current dispatch alone -- snapshotted fresh each write so an earlier
			// persisted record is never retroactively mutated by a later attempt.
			usage: sumUsage(attempts),
			attempts: attempts.map((a) => ({ ...a })),
			...extra,
		});

	let startAttempt = 0;
	let resumedNonterminal = false;
	if (options.resume && persist.load) {
		const prev = await persist.load(outcome.id);
		if (prev?.state === "passed") {
			return {
				outcomeId: outcome.id,
				passed: true,
				attempts: prev.attempt + 1,
				finalConfig: prev.config,
				commit: prev.commit,
				timeline: prev.attempts ?? [],
				usage: prev.usage,
			};
		}
		if (prev?.state === "failed") {
			return {
				outcomeId: outcome.id,
				passed: false,
				attempts: prev.maxAttempts,
				finalConfig: prev.config,
				errors: prev.errors,
				timeline: prev.attempts ?? [],
				usage: prev.usage,
			};
		}
		if (prev) {
			resumedNonterminal = true;
			// Non-terminal: a `retrying` record means that attempt is done (continue
			// at the next one); `running`/`verifying` means redo it from the agent step.
			sessionId = prev.sessionId;
			lastErrors = prev.errors;
			startAttempt = prev.state === "retrying" ? prev.attempt + 1 : prev.attempt;
			// Rehydrate prior attempts (#12); a record written before #12 has no
			// `attempts` field and loads as an empty history, not an error. A
			// `running`/`verifying` resume redoes that attempt's dispatch from
			// scratch, so drop its still-open entry (no `endedAt`) rather than
			// duplicate it once the loop below appends the fresh one.
			const rehydrated = (prev.attempts ?? []).map((a) => ({ ...a }));
			if (rehydrated.length > 0 && rehydrated[rehydrated.length - 1].endedAt === undefined) rehydrated.pop();
			attempts.push(...rehydrated);
			if (lastErrors) prompt = buildRetryPrompt(outcome.prompt, lastErrors, startAttempt, maxAttempts);
		}
	}

	let baseline: "red" | "green" | undefined;
	if ((options.baseline ?? true) && !resumedNonterminal) {
		const config = escalate(base, 0);
		await record("verifying", 0, config);
		let result = await gate.verify(workspace, options.signal);
		let reverifies = 0;
		while (result.inconclusive && reverifies < maxReverifies && !options.signal?.aborted) {
			reverifies++;
			await record("verifying", 0, config);
			result = await gate.verify(workspace, options.signal);
		}
		if (result.inconclusive) {
			lastErrors = `anvil: gate is inconclusive on the fork SHA before any work; the run is void.\n\n${result.errors}`;
			await record("failed", 0, config);
			return {
				outcomeId: outcome.id,
				passed: false,
				attempts: 0,
				finalConfig: config,
				errors: lastErrors,
				gateCommands: result.commands.map((c) => c.cmd),
				timeline: attempts,
			};
		}
		baseline = result.passed ? "green" : "red";
	}

	for (let attempt = startAttempt; attempt < maxAttempts; attempt++) {
		if (options.signal?.aborted) break;
		const config = escalate(base, attempt);

		const current = beginAttempt(attempts, attempt, config);
		await record("running", attempt, config);
		const dispatch = await agent.dispatch({
			prompt: withWorkspaceRules(prompt, workspace.agentRules),
			config,
			resume: sessionId,
			signal: options.signal,
			runId: outcome.id,
			attempt: attempt + 1,
		});
		sessionId = dispatch.sessionId ?? sessionId;
		// Attach usage to this attempt as soon as it's known (before its verdict is
		// decided), so an interim "verifying" record's cumulative usage (#12) already
		// includes the dispatch that just ran.
		current.usage = dispatch.usage;

		// False-pass guard (forge #19/#297): a "successful" turn that returned
		// nothing (empty text + zero tokens) never actually ran, and result text
		// that is itself a provider error means the turn died mid-flight. In both
		// cases DO NOT run the gate — a guard may only force a non-pass, never a
		// pass (the gate stays the sole authority on "done"). Re-dispatch the same
		// prompt: this is a transport/provider glitch, not a code failure to fix.
		const verdict = classifyDispatch(dispatch);
		if (verdict !== "ok") {
			lastErrors =
				verdict === "empty"
					? "The agent returned an empty response with no token usage; the turn did not execute."
					: "The agent turn ended with a provider/API error before completing.";
			const dispatchFailedLast = attempt + 1 >= maxAttempts;
			finishAttempt(current, "dispatch-failed", lastErrors);
			await record(dispatchFailedLast ? "failed" : "retrying", attempt, config);
			continue;
		}

		// Contract guard: if the agent modified a frozen contract (a user-supplied
		// test it must SATISFY, not edit), the run is void. Terminal — never retried,
		// never a pass (same shape as the false-pass guard: a guard may only force a
		// non-pass, never a pass; the gate stays the sole authority on "done").
		const contract = await workspace.assertContract?.();
		if (contract) {
			lastErrors = `anvil: the agent modified the contract (${contract.path}); the run is void.\n\n${contract.diff}`;
			finishAttempt(current, "void", lastErrors);
			await record("failed", attempt, config);
			return {
				outcomeId: outcome.id,
				passed: false,
				baseline,
				attempts: attempt + 1,
				finalConfig: config,
				errors: lastErrors,
				timeline: attempts,
				usage: sumUsage(attempts),
			};
		}

		// Blast-radius guard (#8): with --scope set, the agent may only modify files
		// inside the scope globs. A change outside is void -- terminal, never a pass
		// (same shape as the contract guard). This bounds the damage when the contract
		// under-specifies what "done" means: the agent can't quietly "fix" unrelated files
		// (the motivating case: an agent asked to change one route reaching into another).
		const scope = await workspace.assertScope?.();
		if (scope) {
			lastErrors = describeScopeVoid(scope);
			finishAttempt(current, "void", lastErrors);
			await record("failed", attempt, config);
			return {
				outcomeId: outcome.id,
				passed: false,
				baseline,
				attempts: attempt + 1,
				finalConfig: config,
				errors: lastErrors,
				timeline: attempts,
				usage: sumUsage(attempts),
			};
		}

		await record("verifying", attempt, config);
		let result = await gate.verify(workspace, options.signal);
		// An inconclusive gate is not a real failure and not the agent's doing:
		// re-run the gate in place. The attempt index, rung, prompt and session are
		// untouched, so a flake costs a gate run, never a model dispatch (#46).
		let reverifies = 0;
		while (result.inconclusive && reverifies < maxReverifies && !options.signal?.aborted) {
			reverifies++;
			await record("verifying", attempt, config);
			result = await gate.verify(workspace, options.signal);
		}
		gateCommands = result.commands.map((c) => c.cmd);

		if (result.passed) {
			// The contract again, after the gate: gate commands run in the workspace
			// (and anything the agent left running still could), so the commit must
			// hold the contract the gate was seeded with. Same void as before the gate.
			const contractAfterGate = await workspace.assertContract?.();
			if (contractAfterGate) {
				lastErrors = `anvil: the contract (${contractAfterGate.path}) changed while the gate ran; the run is void.\n\n${contractAfterGate.diff}`;
				finishAttempt(current, "void", lastErrors);
				await record("failed", attempt, config);
				return {
					outcomeId: outcome.id,
					passed: false,
					baseline,
					attempts: attempt + 1,
					finalConfig: config,
					errors: lastErrors,
					gateCommands,
					timeline: attempts,
					usage: sumUsage(attempts),
				};
			}
			await workspace.commit(`anvil: ${outcome.id}`);
			// The commit the gate passed: the one anvil just made, or the agent's own
			// when it committed its work and left nothing for anvil to commit. Absent
			// when the work is not fully committed (a failed commit names no commit).
			const commit = (await workspace.committedHead?.()) ?? undefined;
			finishAttempt(current, "passed", undefined);
			await record("passed", attempt, config, { errors: undefined, commit });
			return {
				outcomeId: outcome.id,
				passed: true,
				baseline,
				attempts: attempt + 1,
				finalConfig: config,
				gateCommands,
				commit,
				timeline: attempts,
				usage: sumUsage(attempts),
			};
		}

		// Still inconclusive after the re-verify budget: the gate cannot judge this
		// workspace (no commands, a verifier that cannot run, a test that flips on
		// every run). Terminal and never a pass, same shape as the guard voids --
		// escalating would pay a stronger model to face the same broken gate.
		if (result.inconclusive) {
			lastErrors = `anvil: gate inconclusive after ${1 + reverifies} verification run(s); the run is void.\n\n${result.errors}`;
			finishAttempt(current, "void", lastErrors);
			await record("failed", attempt, config);
			return {
				outcomeId: outcome.id,
				passed: false,
				baseline,
				attempts: attempt + 1,
				finalConfig: config,
				errors: lastErrors,
				gateCommands,
				timeline: attempts,
				usage: sumUsage(attempts),
			};
		}

		lastErrors = result.errors;
		const isLast = attempt + 1 >= maxAttempts;
		finishAttempt(current, isLast ? "failed" : "retrying", result.errors);
		await record(isLast ? "failed" : "retrying", attempt, config, { errors: result.errors });
		if (!isLast) {
			prompt = buildRetryPrompt(outcome.prompt, result.errors, attempt + 1, maxAttempts);
		}
	}

	return {
		outcomeId: outcome.id,
		passed: false,
		baseline,
		attempts: maxAttempts,
		finalConfig: escalate(base, maxAttempts - 1),
		errors: lastErrors,
		gateCommands,
		timeline: attempts,
		usage: sumUsage(attempts),
	};
}

/** Push a new open {@link AttemptRecord} for an attempt about to dispatch (#12). */
function beginAttempt(attempts: AttemptRecord[], attempt: number, config: ModelEffort): AttemptRecord {
	const entry: AttemptRecord = {
		attempt,
		config,
		// Provisional until `finishAttempt` below settles it; "retrying" is the
		// least-committal placeholder for "not yet resolved".
		verdict: "retrying",
		startedAt: new Date().toISOString(),
	};
	attempts.push(entry);
	return entry;
}

/** Settle an {@link AttemptRecord} at its terminal transition (#12). Usage is set separately, as soon as the dispatch returns. */
function finishAttempt(entry: AttemptRecord, verdict: AttemptRecord["verdict"], errors: string | undefined): void {
	entry.verdict = verdict;
	entry.errors = errors;
	entry.endedAt = new Date().toISOString();
}

/**
 * Cumulative usage across every attempt that has one (#12 Tier 3 -- RunRecord.usage
 * is now this sum, not the last dispatch's). `cost` sums only the attempts that
 * priced one and stays undefined when none did: unknown spend is never reported as $0.
 */
function sumUsage(attempts: AttemptRecord[]): TokenUsage | undefined {
	const withUsage = attempts.filter((a) => a.usage !== undefined);
	if (withUsage.length === 0) return undefined;
	const total = withUsage.reduce<TokenUsage>(
		(sum, a) => ({
			input: sum.input + (a.usage?.input ?? 0),
			output: sum.output + (a.usage?.output ?? 0),
			cacheRead: sum.cacheRead + (a.usage?.cacheRead ?? 0),
			cacheWrite: (sum.cacheWrite ?? 0) + (a.usage?.cacheWrite ?? 0),
		}),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	);
	const costs = withUsage.map((a) => a.usage?.cost).filter((c): c is number => c !== undefined);
	if (costs.length > 0) total.cost = costs.reduce((sum, c) => sum + c, 0);
	return total;
}

/**
 * Append the workspace's rules to a prompt. A guard void is terminal and costs
 * the whole attempt, so the agent is told the fences before it works instead of
 * finding them by voiding the run. Appended at dispatch, on the first prompt and
 * on every retry, so the outcome text itself (and its hash) stays the caller's.
 */
export function withWorkspaceRules(prompt: string, rules: readonly string[] | undefined): string {
	if (!rules || rules.length === 0) return prompt;
	return `${prompt}\n\n## Workspace rules\n\n${rules.map((r) => `- ${r}`).join("\n")}`;
}

/** Paths listed in a scope void; a merge can put thousands of files outside the scope. */
const MAX_SCOPE_PATHS = 50;

/** The void text for a scope-guard result: what was outside, or that the guard could not judge. */
function describeScopeVoid(scope: { outside: string[]; note?: string }): string {
	const head =
		scope.outside.length > 0
			? `anvil: the agent modified ${scope.outside.length} file(s) outside --scope; the run is void.`
			: "anvil: the --scope guard could not read the changes in the workspace; the run is void.";
	const shown = scope.outside.slice(0, MAX_SCOPE_PATHS).map((p) => `  ${p}`);
	if (scope.outside.length > MAX_SCOPE_PATHS) shown.push(`  ... and ${scope.outside.length - MAX_SCOPE_PATHS} more`);
	return [head, ...(scope.note ? [scope.note] : []), ...(shown.length > 0 ? ["", ...shown] : [])].join("\n");
}

/** Outcome-driven retry prompt: fix the root cause, do not work around the checks. */
function buildRetryPrompt(outcome: string, errors: string, attempt: number, max: number): string {
	return `## Outcome

${outcome}

## Current State

Verification attempt ${attempt} of ${max} failed with the errors below. Fix the root cause; do not work around or disable the checks.

## Errors

${errors}

## Acceptance Criteria

- All verification commands pass (typecheck, build, tests)
- No compilation or type errors
- All imports resolve correctly`;
}

/**
 * Classify an agent turn before it reaches the gate. Two failure shapes hide
 * behind a "success" envelope (forge #19/#297): an empty response with zero
 * tokens (the turn never ran), and result text that is itself a provider/API
 * error (the turn died mid-flight). Either one must force a retry rather than
 * being verified — otherwise a repo that already satisfies the gate yields a
 * false pass.
 */
export function classifyDispatch(result: AgentResult): "ok" | "empty" | "api-error" {
	const text = (result.text ?? "").trim();
	const tokens = (result.usage?.input ?? 0) + (result.usage?.output ?? 0);
	if (text === "" && tokens === 0) return "empty";
	if (/^API Error\b/i.test(text)) return "api-error";
	if (text.length < 200 && /(internal server error|overloaded_error|\b50[0-9]\b)/i.test(text)) return "api-error";
	return "ok";
}
