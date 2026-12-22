import { createHash } from "node:crypto";
import { cp, glob, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ContractFile, ExecOptions, ExecResult, Workspace } from "../index.ts";
import { detectPackageManager, type PackageManager } from "./command-gate.ts";
import { NodeExecEnv, type OutputLimits } from "./exec-env.ts";

export interface WorktreeWorkspaceOptions {
	/** Repository to branch from (its root). */
	repoRoot: string;
	/** Branch to create for this run. */
	branch: string;
	/** Worktree location. Defaults to a sibling `<repo>-anvil/<safe-branch>` directory. */
	worktreePath?: string;
	/** Base ref to branch from. Defaults to "HEAD". */
	baseRef?: string;
	/** Env overrides applied to every command run through this workspace. */
	env?: Record<string, string>;
	/** Default per-command timeout (ms). Defaults to no timeout. */
	timeoutMs?: number;
	/** Custom bash path for the underlying exec env. */
	shellPath?: string;
	/**
	 * Glob patterns (relative to the repo root) to link into the worktree before
	 * the agent runs -- e.g. ["**\/.env.local"]. Symlink, with copy fallback.
	 * Linked in but never committed (a fresh worktree lacks gitignored files).
	 */
	linkedFiles?: string[];
	/**
	 * Install dependencies in the worktree before the agent runs, when a lockfile
	 * is present (detected package manager). Failure is fatal -- a broken install
	 * is never handed to the agent. Default false; the CLI defaults it on.
	 */
	install?: boolean;
	/**
	 * Contract file(s) (paths relative to the repo root) copied from the source
	 * tree into the worktree and committed into the base, then frozen: the agent
	 * must SATISFY them, not edit them. {@link WorktreeWorkspace.assertContract}
	 * reports any modification; the engine treats it as a terminal, non-pass failure.
	 */
	contractFiles?: string[];
	/**
	 * Blast-radius globs (relative to the repo root) for `--scope`. When set, the
	 * agent may only modify files matching one of these; {@link WorktreeWorkspace.assertScope}
	 * reports any change outside them and the engine treats it as a terminal,
	 * non-pass failure. The mirror of {@link contractFiles}'s freeze.
	 */
	scopeGlobs?: string[];
}

// The exec env bounds shell output at the source, so a workspace command must
// name a cap. This one sits far above the gate's own 10KB feedback cut and any
// plausible `git status`/`git diff` listing, so the gate and the git bookkeeping
// keep seeing complete output in practice.
const OUTPUT_LIMITS: OutputLimits = { maxBytes: 8 * 1024 * 1024, maxLines: 200_000 };

// Fallback identity used only when the worktree has no configured user.name or
// user.email (anvil#65).
const GIT_IDENTITY: Record<string, string> = {
	GIT_AUTHOR_NAME: "anvil",
	GIT_AUTHOR_EMAIL: "anvil@localhost",
	GIT_COMMITTER_NAME: "anvil",
	GIT_COMMITTER_EMAIL: "anvil@localhost",
};

/**
 * A {@link Workspace} backed by a git worktree and an anvil {@link NodeExecEnv}.
 *
 * Isolation: each run gets its own worktree on a dedicated branch, so parallel
 * runs never touch each other's files. The same exec env ({@link env}) is
 * handed to the agent's tools, so the agent and the gate operate on the same
 * worktree — but each `exec` is a fresh subprocess, so the
 * agent cannot leave shell state behind for the gate. The gate's clean
 * environment is its own per-command `env` overrides over a stable `process.env`.
 */
export class WorktreeWorkspace implements Workspace {
	readonly cwd: string;
	/** The branch this worktree was created on. Surfaced to RunRecord via the Workspace seam. */
	readonly branch: string;
	/** The exec env on the worktree. Handed to the agent's tools (PiAgent). */
	readonly env: NodeExecEnv;
	/** The SHA the worktree was cut from, before the contract seed commit. */
	readonly forkSha: string;
	private readonly repoRoot: string;
	private readonly defaultEnv?: Record<string, string>;
	private readonly defaultTimeoutMs?: number;
	private readonly shellPath?: string;
	private removed = false;
	private seededContract: ContractFile[] = [];
	// HEAD once the contract is seeded. The guards compare against this fixed SHA,
	// never against HEAD: the agent has a shell and can move HEAD with its own
	// commit, which made a diff against HEAD see nothing (#72).
	private baseSha: string;
	private scopeGlobs: string[] = [];
	private gitIdentity: Record<string, string> = GIT_IDENTITY;

	private constructor(args: {
		cwd: string;
		branch: string;
		env: NodeExecEnv;
		forkSha: string;
		repoRoot: string;
		defaultEnv?: Record<string, string>;
		defaultTimeoutMs?: number;
		shellPath?: string;
	}) {
		this.cwd = args.cwd;
		this.branch = args.branch;
		this.env = args.env;
		this.forkSha = args.forkSha;
		this.baseSha = args.forkSha;
		this.repoRoot = args.repoRoot;
		this.defaultEnv = args.defaultEnv;
		this.defaultTimeoutMs = args.defaultTimeoutMs;
		this.shellPath = args.shellPath;
	}

	/** Provision the worktree (creates the branch) and return a ready workspace. */
	static async create(opts: WorktreeWorkspaceOptions): Promise<WorktreeWorkspace> {
		const repoRoot = resolve(opts.repoRoot);
		const worktreePath = opts.worktreePath ? resolve(opts.worktreePath) : defaultWorktreePath(repoRoot, opts.branch);
		const baseRef = opts.baseRef ?? "HEAD";

		const provision = new NodeExecEnv({ cwd: repoRoot, shellPath: opts.shellPath });
		await mkdir(dirname(worktreePath), { recursive: true });
		const add = `git worktree add -b ${shellQuote(opts.branch)} ${shellQuote(worktreePath)} ${shellQuote(baseRef)}`;
		const res = await provision.exec(add, { limits: OUTPUT_LIMITS });
		if (!res.ok) throw new Error(`anvil: could not run git worktree add: ${res.error.message}`);
		if (res.value.exitCode !== 0) {
			throw new Error(`anvil: git worktree add failed (exit ${res.value.exitCode}): ${res.value.output}`);
		}

		const env = new NodeExecEnv({ cwd: worktreePath, shellPath: opts.shellPath });
		const head = await env.exec("git rev-parse HEAD", { limits: OUTPUT_LIMITS });
		const forkSha = head.ok && head.value.exitCode === 0 ? parseSha(head.value.output) : null;
		if (!forkSha) throw new Error(`anvil: could not resolve the fork SHA of the new worktree at ${worktreePath}`);
		const ws = new WorktreeWorkspace({
			cwd: worktreePath,
			branch: opts.branch,
			env,
			forkSha,
			repoRoot,
			defaultEnv: opts.env,
			defaultTimeoutMs: opts.timeoutMs,
			shellPath: opts.shellPath,
		});
		ws.scopeGlobs = opts.scopeGlobs ?? [];
		await ws.prepare({ contractFiles: opts.contractFiles, linkedFiles: opts.linkedFiles, install: opts.install });
		return ws;
	}

	/**
	 * Pre-agent worktree setup: link in host files (e.g. .env.local) and install
	 * dependencies. Runs once, after provisioning, before the agent's first turn.
	 * Install failure is fatal -- a broken install is never handed to the agent.
	 */
	private async prepare(opts: { contractFiles?: string[]; linkedFiles?: string[]; install?: boolean }): Promise<void> {
		this.gitIdentity = await resolveGitIdentity((cmd) => this.exec(cmd));
		if (opts.contractFiles?.length) {
			this.seededContract = await seedContract(
				this.repoRoot,
				this.cwd,
				opts.contractFiles,
				(cmd, o) => this.exec(cmd, o),
				this.gitIdentity,
			);
			const seeded = await this.revParseHead();
			if (!seeded) throw new Error("anvil: could not resolve the worktree HEAD after seeding the contract");
			this.baseSha = seeded;
		}
		if (opts.linkedFiles?.length) {
			await linkFiles(this.repoRoot, this.cwd, opts.linkedFiles);
		}
		if (opts.install && (await hasLockfile(this))) {
			const cmd = installCommand(await detectPackageManager(this));
			const res = await this.exec(cmd, { timeoutMs: 600_000 });
			if (res.exitCode !== 0) {
				throw new Error(
					`anvil: worktree dependency install failed (${cmd}, exit ${res.exitCode}):\n${res.stderr || res.stdout}`.trim(),
				);
			}
		}
	}

	async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
		const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
		const res = await this.env.exec(command, {
			env: { ...this.defaultEnv, ...opts?.env },
			// The exec timeout is in whole seconds; round sub-second timeouts up to 1s.
			...(timeoutMs === undefined ? {} : { timeout: Math.max(1, Math.ceil(timeoutMs / 1000)) }),
			...(opts?.signal === undefined ? {} : { signal: opts.signal }),
			limits: OUTPUT_LIMITS,
		});
		if (res.ok) {
			// The exec env merges the child's stdout and stderr into one ordered view, so
			// the combined text lands in `stdout` and `stderr` stays empty. Every
			// anvil consumer reads them as `stderr || stdout`, so the text a failing
			// command reports is unchanged.
			return { stdout: res.value.output, stderr: "", exitCode: res.value.exitCode };
		}
		// The command could not be run to completion (timeout/spawn/abort/...).
		return { stdout: "", stderr: res.error.message, exitCode: -1, error: res.error.code };
	}

	async readText(path: string): Promise<string | null> {
		const res = await this.env.readTextFile(path);
		return res.ok ? res.value : null;
	}

	async exists(path: string): Promise<boolean> {
		return this.env.exists(path);
	}

	async commit(message: string): Promise<boolean> {
		const status = await this.exec("git status --porcelain");
		if (status.exitCode === 0 && status.stdout.trim() === "") return false;
		// `git add -A` is correct here: the worktree is dedicated to this single run,
		// so there is no concurrent work to clobber — staging everything is the intent.
		const add = await this.exec("git add -A");
		if (add.exitCode !== 0) return false;
		// --no-verify: anvil's worktree commits are mechanism (capture/seed), not
		// developer commits. Project pre-commit hooks (husky/lint-staged/typecheck)
		// assume a dev's full toolchain and can be slow, flaky, or secret-dependent;
		// correctness is the gate's job, not the hook's.
		const commit = await this.exec(`git commit -m ${shellQuote(message)} --no-verify`, { env: this.gitIdentity });
		return commit.exitCode === 0;
	}

	/** The seeded contract files with their content hashes at seed time. */
	get contract(): readonly ContractFile[] {
		return this.seededContract;
	}

	/**
	 * The rules the agent is told (see {@link Workspace.agentRules}): how anvil
	 * uses git here, which files are frozen, and which paths it may change. Each
	 * guard rule states its consequence, because a void is terminal.
	 */
	get agentRules(): readonly string[] {
		const list = (items: readonly string[]) => items.map((i) => `\`${i}\``).join(", ");
		const rules = [
			"anvil commits your work when verification passes; you do not need to commit. Do not merge, rebase, pull, or switch branches in this worktree.",
		];
		if (this.seededContract.length > 0) {
			rules.push(
				`These files are frozen: ${list(this.seededContract.map((c) => c.path))}. Your work must satisfy them as written. If you edit, move, or delete one, the run is void.`,
			);
		}
		if (this.scopeGlobs.length > 0) {
			rules.push(
				`Change only paths that match: ${list(this.scopeGlobs)}. If any other path changes, the run is void, so do not tidy, reformat, or fix files outside them. Files that your commands create or change count too: before you finish, run \`git status\` and undo every change outside these paths.`,
			);
		}
		return rules;
	}

	/**
	 * The commit that holds exactly the worktree's current content: HEAD when
	 * nothing is uncommitted, else null (also null when git cannot answer). So a
	 * commit that failed is never reported as the commit of the work.
	 */
	async committedHead(): Promise<string | null> {
		const status = await this.exec("git status --porcelain");
		if (status.exitCode !== 0 || status.stdout.trim() !== "") return null;
		return this.revParseHead();
	}

	private async revParseHead(): Promise<string | null> {
		const res = await this.exec("git rev-parse HEAD");
		return res.exitCode === 0 ? parseSha(res.stdout) : null;
	}

	/**
	 * Contract integrity: the first seeded contract path whose working-tree
	 * content no longer hashes to its seeded value (modified, deleted or
	 * unreadable), or null when all are intact. No-op when no contract was seeded.
	 * The check reads the file, not git state, so a commit, an amend or a branch
	 * switch by the agent cannot hide an edit (#72).
	 */
	async assertContract(): Promise<{ path: string; diff: string } | null> {
		for (const { path, sha256 } of this.seededContract) {
			const current = await hashFile(join(this.cwd, path));
			if (current === sha256) continue;
			const diff = await this.exec(`git diff ${this.baseSha} -- ${shellQuote(path)}`);
			const fallback = `sha256 at seed: ${sha256}\nsha256 now:     ${current ?? "(missing or unreadable)"}`;
			return { path, diff: diff.exitCode === 0 && diff.stdout.trim() !== "" ? diff.stdout : fallback };
		}
		return null;
	}

	/**
	 * Blast-radius check: the agent-modified paths (working tree, vs the base the
	 * worktree forked from) that match NONE of the configured scope globs, or null
	 * when every change is in scope (or no scope was set). The seeded contract is
	 * committed into the base, so it never appears here -- only the agent's own
	 * edits are scoped, whether it left them uncommitted or committed them itself.
	 * Fails closed: when git cannot list the changes, the result is a violation
	 * with a note, never null.
	 */
	async assertScope(): Promise<{ outside: string[]; note?: string } | null> {
		if (this.scopeGlobs.length === 0) return null;
		const changed = await this.changedPaths();
		if (!changed.ok) return { outside: [], note: changed.error };
		const outside = changed.paths.filter((p) => !this.scopeGlobs.some((g) => matchesGlob(g, p)));
		if (outside.length === 0) return null;
		// A merge brings in every file the other side changed; say so, because the
		// path list alone reads as if the agent edited them all.
		const merges = await this.exec(`git rev-list --merges --max-count=1 ${this.baseSha}..HEAD`);
		const merged = merges.exitCode === 0 && merges.stdout.trim() !== "";
		return merged
			? { outside, note: "The agent merged other commits into the worktree; the files they changed count." }
			: { outside };
	}

	/**
	 * Every path touched in the worktree since the base (modified, added, deleted,
	 * renamed, untracked). `git status` lists what is uncommitted; the diff against
	 * the base SHA adds what the agent committed itself (#72). Either command
	 * failing is an error, not an empty list. `core.quotePath=false` keeps
	 * non-ASCII paths literal, so they match the scope globs.
	 */
	private async changedPaths(): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
		const paths = new Set<string>();
		const committed = await this.exec(`git -c core.quotePath=false diff --name-only --no-renames ${this.baseSha}`);
		if (committed.exitCode !== 0) return { ok: false, error: gitFailure("git diff", committed) };
		for (const line of committed.stdout.split("\n")) {
			if (line.trim() !== "") paths.add(unquoteGitPath(line));
		}
		const res = await this.exec("git -c core.quotePath=false status --porcelain");
		if (res.exitCode !== 0) return { ok: false, error: gitFailure("git status", res) };
		for (const line of res.stdout.split("\n")) {
			if (line.trim() === "") continue;
			const body = line.slice(3); // strip the "XY " status prefix
			const arrow = body.indexOf(" -> "); // rename/copy: both endpoints count
			if (arrow >= 0) {
				paths.add(unquoteGitPath(body.slice(0, arrow)));
				paths.add(unquoteGitPath(body.slice(arrow + 4)));
			} else {
				paths.add(unquoteGitPath(body));
			}
		}
		return { ok: true, paths: [...paths] };
	}

	async cleanup(): Promise<void> {
		if (this.removed) return;
		this.removed = true;
		const env = new NodeExecEnv({ cwd: this.repoRoot, shellPath: this.shellPath });
		await env.exec(`git worktree remove --force ${shellQuote(this.cwd)}`, { limits: OUTPUT_LIMITS });
	}
}

/**
 * Default worktree location: a sibling `<repo>-anvil/<safe-branch>` directory.
 * Exported (#41) so `anvil status --prune` can point at a stale run's worktree
 * without re-deriving this naming scheme.
 */
export function defaultWorktreePath(repoRoot: string, branch: string): string {
	const safe = branch.replace(/[^a-zA-Z0-9._-]/g, "-");
	return join(dirname(repoRoot), `${basename(repoRoot)}-anvil`, safe);
}

/** POSIX single-quote a shell argument. */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Link host files (e.g. .env.local) from the source repo into the worktree:
 * symlink, falling back to a copy. A fresh worktree lacks gitignored files, so
 * a gate that needs them (an app's integration suite) can opt in via `--link`.
 */
async function linkFiles(srcRoot: string, destRoot: string, patterns: string[]): Promise<void> {
	const seen = new Set<string>();
	for (const pattern of patterns) {
		for await (const rel of glob(pattern, { cwd: srcRoot, exclude: excludeHeavyDirs })) {
			if (seen.has(rel)) continue;
			seen.add(rel);
			const dest = join(destRoot, rel);
			await mkdir(dirname(dest), { recursive: true });
			await rm(dest, { force: true });
			try {
				await symlink(join(srcRoot, rel), dest);
			} catch {
				await cp(join(srcRoot, rel), dest);
			}
		}
	}
}

/** Prune node_modules/.git when walking the source tree for linked-file globs. */
function excludeHeavyDirs(path: string): boolean {
	return path === "node_modules" || path === ".git" || path.includes("/node_modules") || path.includes("/.git");
}

/** Resolve the worktree's configured identity once, falling back unless both fields are set. */
async function resolveGitIdentity(exec: (cmd: string) => Promise<ExecResult>): Promise<Record<string, string>> {
	const [name, email] = await Promise.all([exec("git config --get user.name"), exec("git config --get user.email")]);
	if (name.exitCode !== 0 || email.exitCode !== 0) return GIT_IDENTITY;
	const userName = name.stdout.replace(/\r?\n$/, "");
	const userEmail = email.stdout.replace(/\r?\n$/, "");
	if (userName === "" || userEmail === "") return GIT_IDENTITY;
	return {
		GIT_AUTHOR_NAME: userName,
		GIT_AUTHOR_EMAIL: userEmail,
		GIT_COMMITTER_NAME: userName,
		GIT_COMMITTER_EMAIL: userEmail,
	};
}

/**
 * Copy contract file(s) from the source tree into the worktree and commit them
 * into the base, so they are present at HEAD and {@link WorktreeWorkspace.assertContract}
 * can diff against them. Returns the committed relative paths. A missing source
 * file is fatal (a user error in `--contract`).
 */
async function seedContract(
	srcRoot: string,
	destRoot: string,
	files: string[],
	exec: (cmd: string, opts?: ExecOptions) => Promise<ExecResult>,
	gitIdentity: Record<string, string>,
): Promise<ContractFile[]> {
	const seeded: ContractFile[] = [];
	for (const rel of files) {
		const dest = join(destRoot, rel);
		await mkdir(dirname(dest), { recursive: true });
		try {
			await cp(join(srcRoot, rel), dest);
		} catch {
			throw new Error(`anvil: --contract file not found in the source repo: ${rel}`);
		}
		const sha256 = await hashFile(dest);
		if (!sha256) throw new Error(`anvil: could not read the seeded contract file: ${rel}`);
		seeded.push({ path: rel, sha256 });
	}
	const add = await exec(`git add ${files.map(shellQuote).join(" ")}`);
	if (add.exitCode !== 0) {
		throw new Error(`anvil: could not stage contract file(s): ${(add.stderr || add.stdout).trim()}`);
	}
	// `git diff --cached --quiet` exits non-zero when there ARE staged changes.
	const staged = await exec("git diff --cached --quiet");
	if (staged.exitCode !== 0) {
		// --no-verify: see WorktreeWorkspace.commit -- skip project pre-commit hooks.
		const commit = await exec(`git commit -m ${shellQuote("anvil: seed contract")} --no-verify`, {
			env: gitIdentity,
		});
		if (commit.exitCode !== 0) {
			throw new Error(`anvil: could not commit contract file(s): ${(commit.stderr || commit.stdout).trim()}`);
		}
	}
	return seeded;
}

/** One line naming a git command that failed, for a guard's "could not judge" note. */
function gitFailure(what: string, res: ExecResult): string {
	const firstLine = (res.stderr || res.stdout).trim().split("\n")[0] ?? "";
	return `${what} failed (exit ${res.exitCode})${firstLine ? `: ${firstLine}` : ""}`;
}

/** sha256 (hex) of a file's bytes, or null when it is missing or unreadable. */
async function hashFile(path: string): Promise<string | null> {
	try {
		return createHash("sha256")
			.update(await readFile(path))
			.digest("hex");
	} catch {
		return null;
	}
}

/** A full git object name (SHA-1 or SHA-256) from command output, or null. */
function parseSha(output: string): string | null {
	const sha = output.trim();
	return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : null;
}

async function hasLockfile(ws: Workspace): Promise<boolean> {
	for (const f of ["pnpm-lock.yaml", "bun.lock", "bun.lockb", "yarn.lock", "package-lock.json"]) {
		if (await ws.exists(f)) return true;
	}
	return false;
}

/** git status --porcelain double-quotes paths with special chars and C-escapes them; undo that. */
function unquoteGitPath(path: string): string {
	if (path.startsWith('"') && path.endsWith('"')) {
		return path.slice(1, -1).replace(/\\(.)/g, "$1");
	}
	return path;
}

/**
 * Match a repo-relative path against a simple glob: `**` spans path segments,
 * `*` matches within a segment, `?` one non-slash char. Deterministic and
 * fs-free (unlike node's fs.glob), so --scope matching needs no disk walk.
 */
export function matchesGlob(glob: string, path: string): boolean {
	let re = "^";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") {
					re += "(?:[^/]+/)*"; // "**/" -> zero or more path segments
					i++;
				} else {
					re += ".*"; // trailing/bare "**" -> anything, including slashes
				}
			} else {
				re += "[^/]*"; // "*" -> within one segment
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
		}
	}
	return new RegExp(`${re}$`).test(path);
}

/** The install command for a package manager. pnpm prefers the warm store (fast in a fresh worktree). */
export function installCommand(pm: PackageManager): string {
	switch (pm) {
		case "pnpm":
			return "pnpm install --prefer-offline";
		case "bun":
			return "bun install";
		case "yarn":
			return "yarn install";
		default:
			return "npm install";
	}
}
