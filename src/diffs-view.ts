import type { Component } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CommitState } from "./state";

type LineKind =
	| "title"
	| "dim"
	| "warn"
	| "error"
	| "summary"
	| "add"
	| "del"
	| "hunk"
	| "meta"
	| "plain";

export interface DiffsViewDeps {
	/** Repo display label. */
	title: string;
	/** Commit sha the view is pinned to (may be ""). */
	sha: string;
	/** Live accessor for the commit's meat state. */
	commit: () => CommitState | undefined;
	binPresent: () => boolean;
	getRows: () => number;
	onReRun: () => void;
	onClose: () => void;
	onRequestRender: () => void;
}

/**
 * Full-screen "Diffs view" for meat: shows the reading diff (summary +
 * abridged smart diff) for the current commit, with a live "still processing"
 * banner while meat is working in the background.
 *
 * Keys: ↑/↓/PgUp/PgDn scroll · r re-run · q / esc / alt+m close.
 */
export class MeatDiffsView implements Component {
	private scroll = 0;
	private cacheKey = "";
	private cached: string[] = [];
	private pollTimer?: ReturnType<typeof setInterval>;

	constructor(
		private deps: DiffsViewDeps,
		private theme: Theme,
	) {
		// Live-refresh while meat is processing so the view flips to the result
		// the moment it's ready (also covers the in-process indicator).
		this.pollTimer = setInterval(() => {
			if (this.deps.commit()?.status === "processing") {
				this.deps.onRequestRender();
			} else if (this.pollTimer) {
				clearInterval(this.pollTimer);
				this.pollTimer = undefined;
			}
		}, 1000);
		this.pollTimer.unref?.();
	}

	dispose(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
	}

	handleInput(data: string): void {
		if (
			matchesKey(data, "escape") ||
			data === "q" ||
			data === "Q" ||
			data === "m" ||
			data === "M" ||
			matchesKey(data, "alt+m")
		) {
			this.deps.onClose();
			return;
		}
		if (data === "r" || data === "R") {
			this.deps.onReRun();
			return;
		}
		if (matchesKey(data, "up") || data === "k")
			this.scroll = Math.max(0, this.scroll - 1);
		else if (matchesKey(data, "down") || data === "j") this.scroll += 1;
		else if (matchesKey(data, "pageUp"))
			this.scroll = Math.max(0, this.scroll - 20);
		else if (matchesKey(data, "pageDown")) this.scroll += 20;
		else if (matchesKey(data, "home")) this.scroll = 0;
		else if (matchesKey(data, "end")) this.scroll = 1 << 30;
		else return;
		this.deps.onRequestRender();
	}

	invalidate(): void {
		this.cacheKey = "";
		this.cached = [];
	}

	render(width: number): string[] {
		const commit = this.deps.commit();
		const processing = commit?.status === "processing";
		const key = `${width}|${this.deps.sha}|${commit?.status ?? "none"}|${this.scroll}|${
			processing ? Date.now() : (commit?.finishedAt ?? 0)
		}`;
		if (key !== this.cacheKey) {
			this.cacheKey = key;
			this.cached = this.build(width);
		}
		return this.cached;
	}

	private style(kind: LineKind, text: string): string {
		const t = this.theme;
		switch (kind) {
			case "title":
				return t.fg("accent", t.bold(text));
			case "summary":
				return t.fg("accent", t.bold(text));
			case "add":
				return t.fg("success", text);
			case "del":
				return t.fg("error", text);
			case "hunk":
				return t.fg("accent", text);
			case "meta":
				return t.bold(text);
			case "warn":
				return t.fg("warning", text);
			case "error":
				return t.fg("error", text);
			case "dim":
				return t.fg("dim", text);
			default:
				return text;
		}
	}

	private wrap(text: string, width: number): string[] {
		if (text.length <= width) return [text];
		const out: string[] = [];
		for (let i = 0; i < text.length; i += Math.max(1, width)) {
			out.push(text.slice(i, i + width));
		}
		return out;
	}

	private build(width: number): string[] {
		const maxLines = Math.max(10, this.deps.getRows() - 5);
		const out: string[] = [];
		const push = (kind: LineKind, text: string) => {
			for (const chunk of this.wrap(text, width))
				out.push(this.style(kind, chunk));
		};

		const short = this.deps.sha ? this.deps.sha.slice(0, 7) : "(none)";
		push("title", " meat — reading diff ");
		push(
			"dim",
			` repo ${this.deps.title} · commit ${short} · ${
				this.deps.binPresent()
					? "meat installed"
					: "meat not installed (run /meat install)"
			}`,
		);
		out.push("");

		const commit = this.deps.commit();

		if (!commit) {
			push("plain", "No meat result yet.");
			push(
				"dim",
				"The extension processes new commits automatically in the background.",
			);
			push(
				"dim",
				"Press r to run meat on this commit now (first run needs OPENAI_API_KEY / ANTHROPIC_API_KEY).",
			);
		} else if (commit.status === "processing") {
			push("warn", ` ⏳ meat is still processing commit ${short}…`);
			push(
				"dim",
				` started ${new Date(commit.startedAt).toLocaleTimeString()} — this can take a minute or two for large diffs.`,
			);
			push("dim", "The reading diff will appear here when it's ready.");
		} else if (commit.status === "error") {
			push("error", ` ✗ meat failed for commit ${short}`);
			for (const line of (commit.result?.error ?? "unknown error")
				.split("\n")
				.slice(0, 12)) {
				push("plain", line);
			}
			push(
				"dim",
				"Hint: meat needs OPENAI_API_KEY or ANTHROPIC_API_KEY in your environment. Press r to retry.",
			);
		} else {
			const result = commit.result;
			if (result?.summary) push("summary", ` # ${result.summary}`);
			if (result?.elision) push("dim", ` ${result.elision}`);
			const diff = result?.smartDiff ?? "";
			if (diff.trim().length > 0) {
				out.push("");
				for (const line of diff.split("\n")) {
					if (line.startsWith("+")) push("add", line);
					else if (line.startsWith("-")) push("del", line);
					else if (line.startsWith("@@")) push("hunk", line);
					else if (
						/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename|mode )/.test(
							line,
						)
					) {
						push("meta", line);
					} else if (line.trim() === "") {
						out.push("");
					} else {
						push("dim", line);
					}
				}
			} else {
				push("dim", "(no meaningful change remained after abridging)");
			}
		}

		// Scrollable content + fixed footer
		const viewport = Math.max(1, maxLines - 1);
		const scroll = Math.min(this.scroll, Math.max(0, out.length - viewport));
		this.scroll = scroll;
		const view = out.slice(scroll, scroll + viewport);
		while (view.length < viewport) view.push("");
		view.push(
			this.style(
				"dim",
				"↑/↓/PgUp/PgDn scroll · r re-run · q / esc / alt+m close",
			),
		);
		return view;
	}
}
