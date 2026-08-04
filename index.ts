import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import {
	getRepoState,
	loadState,
	pruneStaleProcessing,
	saveStateNow,
} from "./src/state";
import { ensureMeatInstalled, locateMeat } from "./src/installer";
import { CommitWatcher } from "./src/watcher";
import { firstLine } from "./src/runner";
import { MeatDiffsView } from "./src/diffs-view";

/** Commands that create or advance history — trigger an immediate HEAD check. */
const GIT_COMMIT_RE =
	/\bgit\s+(commit\b|commit\s+-|amend\b|cherry-pick\b|merge\b|rebase\b|revert\b)/i;

export default function (pi: ExtensionAPI) {
	loadState();

	let watcher: CommitWatcher | undefined;
	let sessionCtx: ExtensionContext | undefined;
	let diffsOpen = false;

	const notify = (
		message: string,
		kind: "info" | "warning" | "error" = "info",
	) => {
		if (sessionCtx?.hasUI) sessionCtx.ui.notify(message, kind);
	};

	const setStatus = (text: string | undefined) => {
		if (sessionCtx?.mode === "tui") sessionCtx.ui.setStatus("meat", text);
	};

	/** One-line widget above the editor: current meat state + toggle hint. */
	const refreshWidget = () => {
		const ctx = sessionCtx;
		if (!ctx || ctx.mode !== "tui") return;
		const root = watcher?.repo;
		const rs = root ? getRepoState(root) : undefined;
		const head = rs?.lastSeenHead;
		if (!head) {
			ctx.ui.setWidget("meat", undefined);
			return;
		}
		const short = head.slice(0, 7);
		const commit = rs!.commits[head];
		if (commit?.status === "processing") {
			ctx.ui.setWidget("meat", [
				`meat: ⏳ processing commit ${short}…  (alt+m to view)`,
			]);
		} else if (commit?.status === "done") {
			const summary = (commit.result?.summary ?? "").slice(0, 70);
			ctx.ui.setWidget("meat", [
				`meat: ✓ ${short}${summary ? ` — ${summary}` : ""}  (alt+m to view)`,
			]);
		} else if (commit?.status === "error") {
			ctx.ui.setWidget("meat", [
				`meat: ✗ ${short} — ${firstLine(commit.result?.error ?? "failed")}  (alt+m to view)`,
			]);
		} else {
			ctx.ui.setWidget("meat", undefined);
		}
	};

	const gitOut = async (
		cwd: string,
		args: string[],
	): Promise<string | undefined> => {
		try {
			const res = await pi.exec("git", args, { cwd, timeout: 5000 });
			return res.code === 0 ? res.stdout.trim() : undefined;
		} catch {
			return undefined;
		}
	};

	const gitRoot = (cwd: string) =>
		gitOut(cwd, ["rev-parse", "--show-toplevel"]);
	const currentHead = (cwd: string) => gitOut(cwd, ["rev-parse", "HEAD"]);

	/** Open the meat Diffs view (the alt+m toggle). */
	const openDiffs = async (
		ctx: ExtensionCommandContext | ExtensionContext,
		opts: { sha?: string } = {},
	) => {
		if (diffsOpen) return;
		if (ctx.mode !== "tui") {
			notify("the meat diffs view is only available in the TUI", "warning");
			return;
		}
		diffsOpen = true;
		try {
			const root = watcher?.repo ?? (await gitRoot(ctx.cwd));
			const rs = root ? getRepoState(root) : undefined;
			const sha: string =
				opts.sha ?? rs?.lastSeenHead ?? (await currentHead(ctx.cwd)) ?? "";
			if (!root && !sha) {
				notify(
					"not in a git repository — meat needs a repo to summarize",
					"warning",
				);
				return;
			}
			const commit = rs && sha ? rs.commits[sha] : undefined;

			// Requirement: if the commit is still being processed, tell the user.
			if (commit?.status === "processing") {
				notify(`meat is still processing commit ${sha.slice(0, 7)}…`, "info");
			}

			await ctx.ui.custom<"closed">((tui, theme, _kb, done) => {
				return new MeatDiffsView(
					{
						title: root ? basename(root) : ctx.cwd,
						sha,
						commit: () => (rs && sha ? rs.commits[sha] : undefined),
						binPresent: () => !!locateMeat(),
						getRows: () => tui.terminal.rows,
						onReRun: () => {
							const r = watcher?.repo;
							if (r && sha)
								void watcher?.processCommit(getRepoState(r), sha, true);
						},
						onClose: () => done("closed"),
						onRequestRender: () => tui.requestRender(),
					},
					theme,
				);
			});
		} finally {
			diffsOpen = false;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionCtx = ctx;
		pruneStaleProcessing();
		saveStateNow();

		watcher = new CommitWatcher(ctx.cwd, {
			getBin: () => locateMeat(),
			notify,
			setStatus,
			refresh: refreshWidget,
		});
		watcher.start();
		refreshWidget();

		// Ensure the latest meat.dev CLI is installed and on PATH (background).
		void ensureMeatInstalled({})
			.then((report) => {
				if (!report.ok) {
					setStatus(`meat: install failed — ${firstLine(report.message)}`);
					notify(
						`meat install failed: ${firstLine(report.message)}`,
						"warning",
					);
				} else if (report.message.startsWith("installed")) {
					setStatus(undefined);
					notify(report.message, "info");
				}
				refreshWidget();
			})
			.catch((err) => {
				notify(
					`meat install error: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			});
	});

	pi.on("session_shutdown", async () => {
		watcher?.stop();
		watcher = undefined;
		sessionCtx = undefined;
		saveStateNow();
	});

	// Fast-path: a commit created through the agent's bash tool.
	pi.on("tool_result", (event) => {
		if (
			event.toolName === "bash" &&
			typeof event.input?.command === "string" &&
			GIT_COMMIT_RE.test(event.input.command)
		) {
			watcher?.poke();
		}
	});

	// Fast-path: a commit created via `!` user bash.
	pi.on("user_bash", (event) => {
		if (GIT_COMMIT_RE.test(event.command)) watcher?.poke();
	});

	pi.registerCommand("meat", {
		description:
			"Open the meat reading-diff view (toggle: alt+m). Subcommands: install | run [rev] | status",
		handler: async (args, ctx) => {
			const [sub, rev] = (args ?? "").trim().split(/\s+/);

			if (sub === "install") {
				notify("meat: installing latest…", "info");
				const report = await ensureMeatInstalled({ force: true });
				notify(
					report.ok
						? report.message
						: `meat install failed: ${firstLine(report.message)}`,
					report.ok ? "info" : "warning",
				);
				refreshWidget();
				return;
			}

			if (sub === "run") {
				const root = watcher?.repo ?? (await gitRoot(ctx.cwd));
				if (!root) {
					notify("not in a git repository", "warning");
					return;
				}
				const rs = getRepoState(root);
				const sha = rev || rs.lastSeenHead || (await currentHead(ctx.cwd));
				if (!sha) {
					notify("no commit to run meat on", "warning");
					return;
				}
				notify(`meat: processing ${sha.slice(0, 7)}…`, "info");
				await watcher?.processCommit(rs, sha, true);
				refreshWidget();
				return;
			}

			if (sub === "status") {
				const root = watcher?.repo;
				const rs = root ? getRepoState(root) : undefined;
				const head = rs?.lastSeenHead;
				const c = head ? rs!.commits[head] : undefined;
				notify(
					`meat ${locateMeat() ? "installed" : "NOT installed"} · repo ${
						root ? basename(root) : "n/a"
					} · HEAD ${head ? head.slice(0, 7) : "n/a"} · ${c?.status ?? "no result"}`,
					"info",
				);
				return;
			}

			await openDiffs(ctx);
		},
	});

	pi.registerShortcut("alt+m", {
		description: "Toggle the meat diffs view",
		handler: (ctx) => {
			void openDiffs(ctx);
		},
	});
}
