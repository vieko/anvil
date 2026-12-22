// ── Anvil engine contract ────────────────────────────────────
//
// The four seams the engine is built from. All are runtime-agnostic
// interfaces; their node-bound implementations live behind
// "@anvil/core/node". Tests drive the engine through fakes of these
// interfaces — no real model, git, or filesystem required.

/** Reasoning effort levels, weakest to strongest. Mirrors pi-ai's ThinkingLevel plus a top "max" rung. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** A (model, effort) pair. The engine escalates this on each verify-fail retry. */
export interface ModelEffort {
	model: string;
	effort?: Effort;
}

// ── What: the outcome to achieve ─────────────────────────────

export interface Outcome {
	/** Stable identifier (e.g. a spec filename or task id). */
	id: string;
	/** The outcome prompt: what must be true when done, not how to do it. */
	prompt: string;
	/** Base model/effort for attempt 0. The engine climbs the escalation ladder from here. */
	base?: ModelEffort;
}

// ── Who: the agent seam ──────────────────────────────────────
// Wraps a single complete agentic turn. Under "@anvil/core/node" this is a
// pi coding-agent SDK session's `prompt()`.

export interface TokenUsage {
	input: number;
	output: number;
	cacheRead: number;
	/** Cache-write tokens, when the provider reports them (#12 Tier 3 usage accounting). */
	cacheWrite?: number;
	/**
	 * USD cost of this usage, unrounded, when the model has a price table. Priced
	 * by the agent implementation (see `@anvil/core/node`), never re-derived from
	 * tokens here: the pure engine only sums it.
	 */
	cost?: number;
}

export interface AgentDispatch {
	prompt: string;
	config: ModelEffort;
	/** Resume a prior session so loop iterations continue the same conversation. */
	resume?: string;
	signal?: AbortSignal;
	/**
	 * The recorded run id (the outcome's {@link Outcome.id}, as persisted in
	 * {@link RunRecord.outcomeId}). Node agent implementations expose this to
	 * commands the agent executes (e.g. the bash tool) as `ANVIL_RUN_ID`.
	 */
	runId?: string;
	/**
	 * Current 1-based attempt number for this dispatch. Node agent
	 * implementations expose this to commands the agent executes as
	 * `ANVIL_ATTEMPT`.
	 */
	attempt?: number;
}

export interface AgentResult {
	/** Final assistant text, for logging and feedback. */
	text: string;
	/** Token usage for cost accounting (priced from a model table by the caller). */
	usage?: TokenUsage;
	/** Provider/session id for resume + fork. */
	sessionId?: string;
}

export interface Agent {
	dispatch(d: AgentDispatch): Promise<AgentResult>;
}

/**
 * A live activity event emitted by the agent during a dispatch, for streaming
 * and logging. Provider-agnostic: node impls translate their native events
 * (e.g. pi's AgentEvent) into this minimal shape so the surface can render it.
 *
 * `tool-start`/`tool-end` are the agent's actions (the `-v` view); `reasoning`
 * is the model's thinking trace, surfaced separately so the surface can gate it
 * behind an opt-in (`--reasoning`) without leaking prose into the default view.
 */
export type AgentActivity =
	| { kind: "tool-start"; tool: string; summary?: string }
	| { kind: "tool-end"; tool: string; ok: boolean }
	| { kind: "reasoning"; text: string }
	/** Informational warning; does not itself determine whether the run passed. */
	| { kind: "warning"; text: string };

/** Sink for {@link AgentActivity} events. Wired by the surface to render `-v` output. */
export type AgentEventSink = (event: AgentActivity) => void;

// ── Where: the workspace seam ────────────────────────────────
// Isolation + command execution. Under "@anvil/core/node" this is anvil's
// node exec env (filesystem + shell) pointed at a git worktree.

/**
 * Why a command could not be run to completion (the codes pi's 0.x ExecutionEnv used).
 * The gate treats any of these as inconclusive (environment/flake), never as a
 * real, fixable failure.
 */
export type ExecError = "aborted" | "timeout" | "shell_unavailable" | "spawn_error" | "callback_error" | "unknown";

export interface ExecResult {
	stdout: string;
	stderr: string;
	/** Process exit code. -1 when the command could not be run (see {@link error}). */
	exitCode: number;
	/**
	 * Set when the command could not be run to completion (timeout, spawn failure,
	 * abort, ...). The crucial distinction for flake-resistance:
	 *   - `error` unset + exitCode !== 0  =>  a REAL failure (actionable, fed back)
	 *   - `error` set                     =>  the command could not run (env/flake)
	 */
	error?: ExecError;
}

export interface ExecOptions {
	timeoutMs?: number;
	/** Environment overrides for this command, layered over the workspace defaults. */
	env?: Record<string, string>;
	signal?: AbortSignal;
}

/** A contract file frozen into the workspace, with its content hash at seed time. */
export interface ContractFile {
	/** Path relative to the workspace root. */
	path: string;
	/** sha256 (hex) of the file's bytes as seeded. */
	sha256: string;
}

export interface Workspace {
	/** Absolute working directory the agent and gate operate in. */
	readonly cwd: string;
	/**
	 * The git branch this workspace's worktree lives on, when applicable. Recorded
	 * into {@link RunRecord} so `status` can point to where a result lives. Optional:
	 * non-git fakes (and the in-memory persister's callers) simply omit it.
	 */
	readonly branch?: string;
	/**
	 * The commit the workspace was cut from, before anvil seeded anything. With
	 * {@link committedHead} it binds a verdict to exact commits: what the work
	 * started from and what the gate passed. Optional, like {@link branch}.
	 */
	readonly forkSha?: string;
	/** The contract files seeded and frozen in this workspace (see `--contract`); empty or absent when none. */
	readonly contract?: readonly ContractFile[];
	/**
	 * The commit that holds exactly the workspace's current content: its HEAD when
	 * nothing is uncommitted, else null (also null when it cannot be resolved). A
	 * failed commit therefore names no commit, rather than one without the work.
	 */
	committedHead?(): Promise<string | null>;
	exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
	/** Read a UTF-8 text file relative to {@link cwd}. Returns null when missing or unreadable. */
	readText(path: string): Promise<string | null>;
	/** True when the path exists relative to {@link cwd}. */
	exists(path: string): Promise<boolean>;
	/** Commit current changes. Returns false when there was nothing to commit. */
	commit(message: string): Promise<boolean>;
	/**
	 * Optional integrity check for the agent-immutable contract files seeded into
	 * the workspace (see `--contract`). Returns the first path that differs from
	 * its seeded base, or null when all are intact (or none were seeded). The
	 * engine treats a violation as a terminal, non-pass failure.
	 */
	assertContract?(): Promise<{ path: string; diff: string } | null>;
	/**
	 * Optional blast-radius guard for `--scope`: returns the agent-modified paths
	 * that fall OUTSIDE the configured scope globs, or null when every change is in
	 * scope (or no scope was set). The mirror of {@link assertContract} -- the
	 * contract = files the agent must NOT touch; scope = the only files it MAY touch. The
	 * engine treats any non-null result as a terminal, non-pass failure: an empty
	 * `outside` with a `note` means the guard could not read the changes at all, and
	 * a guard that cannot judge must not let the run pass. `note` is one line of
	 * context for the reader of the void.
	 */
	assertScope?(): Promise<{ outside: string[]; note?: string } | null>;
	/**
	 * What the agent must know about this workspace to stay inside its guards,
	 * one rule per entry, written for the agent. The engine appends them to every
	 * prompt. They only inform: {@link assertContract} and {@link assertScope}
	 * enforce, so a rule the agent ignores still voids the run.
	 */
	readonly agentRules?: readonly string[];
	cleanup(): Promise<void>;
}

// ── The authority: the gate seam ─────────────────────────────
// The ONLY thing that can declare an outcome "done". The agent cannot vote
// on its own success.

export interface CommandResult {
	cmd: string;
	passed: boolean;
	output: string;
	durationMs: number;
	/** The verifier itself could not run; its failure is inconclusive, not work failure. */
	crash?: true;
}

export interface GateResult {
	passed: boolean;
	/** Actionable error text fed back to the agent on failure. */
	errors: string;
	commands: CommandResult[];
	/**
	 * True when the gate could not produce a trustworthy verdict (flaky test,
	 * environment failure). An inconclusive gate is NOT a real failure — the
	 * engine re-verifies rather than feeding garbage back to the agent.
	 * (Full flake-resistance is an A3 gate concern; the seam exists from day one.)
	 */
	inconclusive?: boolean;
}

export interface Gate {
	/** Default per-command timeout in milliseconds, when the gate uses command limits. */
	readonly timeoutMs?: number;
	verify(ws: Workspace, signal?: AbortSignal): Promise<GateResult>;
}

// ── The state machine ────────────────────────────────────────

export type RunState = "pending" | "running" | "verifying" | "retrying" | "passed" | "failed";

/**
 * Per-attempt outcome, appended to {@link RunRecord.attempts} as each attempt
 * starts and finalized at its terminal transition (#12 Tier 3). This is what
 * answers escalation-tuning questions (which rung first-passes, what a strong
 * rung costs, fresh-handoff vs resume) that a single overwriting record cannot:
 * attempt 0's config and spend used to vanish the moment attempt 1 started.
 */
export interface AttemptRecord {
	/** 0-based, matches the {@link RunRecord.attempt} in effect while this attempt ran. */
	attempt: number;
	/** What this attempt actually dispatched, post-escalation-clamp. */
	config: ModelEffort;
	verdict: "passed" | "failed" | "retrying" | "void" | "dispatch-failed";
	/** This attempt's own usage (its dispatch total, see {@link TokenUsage} / pi-agent), not cumulative. */
	usage?: TokenUsage;
	/** Gate/guard text fed to the next attempt's prompt, if any. */
	errors?: string;
	startedAt: string;
	/** Unset only while this attempt is still running. */
	endedAt?: string;
}

/** A persisted snapshot of one run. Written at every state transition for crash-resumability. */
export interface RunRecord {
	outcomeId: string;
	state: RunState;
	attempt: number;
	maxAttempts: number;
	/**
	 * The (model, effort) this attempt dispatched. This record is the sole
	 * source of truth for attempt -> config correlation: the escalation ladder
	 * clamps and skips rungs based on catalog capability data (see
	 * `EscalationPolicy.supportedEfforts`), so external tooling (e.g. anything
	 * reading `ANVIL_ATTEMPT` from the agent's bash env) must not re-derive the
	 * config from ladder math.
	 */
	config: ModelEffort;
	errors?: string;
	sessionId?: string;
	/** Cumulative usage across every attempt (sum of {@link attempts}`[].usage`), per #12. */
	usage?: TokenUsage;
	/** Per-attempt history: one entry per attempt, oldest first (#12 Tier 3). */
	attempts: AttemptRecord[];
	/** The worktree branch this run lives on, so `status` can point at the result. */
	branch?: string;
	/** The commit the worktree was cut from ({@link Workspace.forkSha}). */
	forkSha?: string;
	/** The commit the gate passed. Set only on a `passed` record. */
	commit?: string;
	/** OS pid of the process that ran this attempt, so a reader can check liveness instead of only a heartbeat age. */
	pid?: number;
	/** Default per-command gate timeout in milliseconds, when supplied by the gate. */
	gateTimeoutMs?: number;
	/** Free-text annotation for a record rewritten by tooling (e.g. `anvil status --prune`) rather than the run loop. */
	note?: string;
	updatedAt: string;
}

/**
 * Persistence seam — a {@link RunRecord} is written at every state transition.
 * `load` lets `runToGate({ resume: true })` continue a crashed run; `list` backs
 * status queries. Both are optional: a write-only sink (e.g. an audit log) is a
 * valid persister, but resume requires `load`. In-memory: `MemoryStatePersister`
 * (pure, `@anvil/core`). Durable: `FileStatePersister` (`@anvil/core/node`).
 */
export interface StatePersister {
	save(record: RunRecord): Promise<void>;
	/** Latest record for an outcome, or null. */
	load?(outcomeId: string): Promise<RunRecord | null>;
	/** Latest record per outcome, newest first. */
	list?(): Promise<RunRecord[]>;
}

/** Escalation seam — a pure function mapping (base config, attempt) to the config to dispatch. */
export type Escalator = (base: ModelEffort, attempt: number) => ModelEffort;
