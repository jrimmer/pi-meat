import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Persistent state for the pi-meat extension. Stored in ~/.pi-meat/state.json.
 * The meat CLI itself keeps its own content-addressed cache in ~/.meat, so a
 * re-run after a crash is instant.
 */

export interface MeatResult {
	summary?: string;
	smartDiff?: string;
	inputTokens?: number;
	outputTokens?: number;
	elision?: string;
	/** Set when meat failed (missing credentials, not installed, ...). */
	error?: string;
	at?: number;
}

export type CommitStatus = "processing" | "done" | "error";

export interface CommitState {
	status: CommitStatus;
	startedAt: number;
	finishedAt?: number;
	result?: MeatResult;
}

export interface RepoState {
	root: string;
	lastSeenHead?: string;
	commits: Record<string, CommitState>;
}

export interface MeatState {
	install: {
		binPath?: string;
		lastCheckAt?: number;
		lastError?: string;
	};
	repos: Record<string, RepoState>;
}

export const stateDir = join(homedir(), ".pi-meat");
export const stateFile = join(stateDir, "state.json");

/** After this long a "processing" entry is considered dead (crashed session). */
export const STALE_PROCESSING_MS = 10 * 60 * 1000;

let state: MeatState = { install: {}, repos: {} };
let saveTimer: ReturnType<typeof setTimeout> | undefined;

export function loadState(): MeatState {
	try {
		if (existsSync(stateFile)) {
			const parsed = JSON.parse(
				readFileSync(stateFile, "utf8"),
			) as Partial<MeatState>;
			state = {
				install: { ...(parsed.install ?? {}) },
				repos: parsed.repos ?? {},
			};
		}
	} catch {
		state = { install: {}, repos: {} };
	}
	return state;
}

export function getState(): MeatState {
	return state;
}

export function saveStateSoon(): void {
	if (saveTimer) clearTimeout(saveTimer);
	saveTimer = setTimeout(() => saveStateNow(), 250);
}

export function saveStateNow(): void {
	try {
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
	} catch {
		// best-effort persistence
	}
}

export function getRepoState(root: string): RepoState {
	let rs = state.repos[root];
	if (!rs) {
		rs = { root, commits: {} };
		state.repos[root] = rs;
	}
	return rs;
}

/** Drop "processing" entries older than STALE_PROCESSING_MS (crashed sessions). */
export function pruneStaleProcessing(): void {
	const now = Date.now();
	for (const rs of Object.values(state.repos)) {
		for (const [sha, c] of Object.entries(rs.commits)) {
			if (
				c.status === "processing" &&
				now - c.startedAt > STALE_PROCESSING_MS
			) {
				delete rs.commits[sha];
			}
		}
	}
}
