import { spawn } from "node:child_process";
import {
	getRepoState,
	saveStateSoon,
	STALE_PROCESSING_MS,
	type RepoState,
} from "./state";
import { runMeat } from "./runner";

interface WatcherCallbacks {
	getBin: () => string | undefined;
	notify: (message: string, kind?: "info" | "warning" | "error") => void;
	setStatus: (text: string | undefined) => void;
	refresh: () => void;
}

const POLL_MS = 4000;

/**
 * Watches the session's git repo for new commits and starts meat processing
 * on each new HEAD in the background.
 *
 * Detection is by polling `git rev-parse HEAD` (cheap) plus an immediate poke
 * when a `git commit`-like command is seen in the agent's bash tool or `!`
 * user bash. The first HEAD seen while the session starts is the baseline and
 * is not processed.
 */
export class CommitWatcher {
	private timer?: ReturnType<typeof setInterval>;
	private repoRoot?: string;
	private checking = false;
	private disposed = false;

	constructor(
		private cwd: string,
		private cb: WatcherCallbacks,
	) {}

	get repo(): string | undefined {
		return this.repoRoot;
	}

	start(): void {
		this.disposed = false;
		void this.check();
		this.timer = setInterval(() => void this.check(), POLL_MS);
		this.timer.unref?.();
	}

	stop(): void {
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Check right away — called after a commit-like git command completes. */
	poke(): void {
		setTimeout(() => void this.check(), 1200);
	}

	private async git(args: string[], cwd: string): Promise<string> {
		return new Promise((resolve) => {
			const child = spawn("git", args, {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let out = "";
			child.stdout?.on("data", (d: Buffer) => {
				out += d.toString();
			});
			child.on("error", () => resolve(""));
			child.on("close", (code) => resolve(code === 0 ? out.trim() : ""));
		});
	}

	private async check(): Promise<void> {
		if (this.checking || this.disposed) return;
		this.checking = true;
		try {
			if (!this.repoRoot) {
				const root = await this.git(["rev-parse", "--show-toplevel"], this.cwd);
				if (!root) return; // not a git repo (or git missing)
				this.repoRoot = root;
			}
			const head = await this.git(["rev-parse", "HEAD"], this.repoRoot);
			if (!head) return;
			const rs = getRepoState(this.repoRoot);
			if (!rs.lastSeenHead) {
				rs.lastSeenHead = head;
				saveStateSoon();
				// Recover a stale in-flight processing from a crashed previous session.
				const prev = rs.commits[head];
				if (
					prev?.status === "processing" &&
					Date.now() - prev.startedAt > STALE_PROCESSING_MS
				) {
					void this.processCommit(rs, head);
				}
				return;
			}
			if (rs.lastSeenHead !== head) {
				rs.lastSeenHead = head;
				saveStateSoon();
				void this.processCommit(rs, head);
			}
		} finally {
			this.checking = false;
		}
	}

	/**
	 * Run meat on a commit in the background and record the outcome.
	 * With force, re-runs even when the commit was already processed.
	 */
	async processCommit(
		rs: RepoState,
		sha: string,
		force = false,
	): Promise<void> {
		const existing = rs.commits[sha];
		if (!force) {
			if (existing?.status === "done") return;
			if (existing?.status === "processing") {
				if (Date.now() - existing.startedAt < STALE_PROCESSING_MS) {
					this.cb.notify(
						`meat is still processing commit ${sha.slice(0, 7)}…`,
						"info",
					);
					return;
				}
				// fall through: stale processing entry, re-run
			}
		}
		const short = sha.slice(0, 7);
		rs.commits[sha] = { status: "processing", startedAt: Date.now() };
		saveStateSoon();
		this.cb.setStatus(`meat: processing ${short}…`);
		this.cb.refresh();

		const bin = this.cb.getBin() ?? "meat";
		const result = await runMeat({
			cwd: this.repoRoot ?? this.cwd,
			revision: sha,
			bin,
		});

		const commit = rs.commits[sha];
		if (!commit) return; // state was reset mid-flight
		commit.status = result.error ? "error" : "done";
		commit.finishedAt = Date.now();
		commit.result = result;
		saveStateSoon();

		if (result.error) {
			this.cb.setStatus(`meat: failed on ${short}`);
			this.cb.notify(
				`meat: failed for ${short} — ${result.error.split("\n")[0].trim()}`,
				"warning",
			);
		} else {
			this.cb.setStatus(undefined);
			this.cb.notify(
				`meat: reading diff ready for ${short} — ${result.summary || "(no summary)"}`,
				"info",
			);
		}
		this.cb.refresh();
	}
}
