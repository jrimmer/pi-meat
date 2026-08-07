/**
 * Functional test harness for the pi-meat extension.
 * Loads index.ts via jiti with a stub `pi` API, drives session_start, makes a
 * new git commit, and verifies the watcher pipeline (processing → done/error)
 * and the state file.
 */
import { createJiti } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import { execFile } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const handlers = new Map();
const commands = [];
const shortcuts = [];

const stubPi = {
	on(event, handler) {
		handlers.set(event, handler);
	},
	registerCommand(name, opts) {
		commands.push({ name, ...opts });
	},
	registerShortcut(key, opts) {
		shortcuts.push({ key, ...opts });
	},
	async exec(command, args, opts = {}) {
		try {
			const { stdout } = await execFileP(command, args, {
				cwd: opts.cwd ?? process.cwd(),
				timeout: opts.timeout ?? 10000,
			});
			return { stdout, stderr: "", code: 0, killed: false };
		} catch (err) {
			return {
				stdout: err.stdout ?? "",
				stderr: err.stderr ?? err.message,
				code: err.code ?? -1,
				killed: false,
			};
		}
	},
};

const ui = {
	notify() {},
	setStatus() {},
	setWidget() {},
	custom() {
		return Promise.resolve(undefined);
	},
};

const jiti = createJiti("/Users/jrimmer/work/pi-meat/harness.js");
const mod = await jiti.import("/Users/jrimmer/work/pi-meat/index.ts");
mod.default(stubPi);

const checks = [];
const check = (name, cond) => {
	checks.push([name, !!cond]);
	console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
};

// 1. Registrations
check(
	"command /meat registered",
	commands.some((c) => c.name === "meat"),
);
check(
	"shortcut alt+m registered",
	shortcuts.some((s) => s.key === "alt+m"),
);
check("session_start handler", handlers.has("session_start"));
check("tool_result handler", handlers.has("tool_result"));
check("user_bash handler", handlers.has("user_bash"));

// 2. Drive session_start (print mode → ui inert)
const ctx = {
	mode: "print",
	hasUI: false,
	cwd: process.argv[2] ?? "/tmp/meat-test",
	ui,
};
await handlers.get("session_start")({}, ctx);

// Give the watcher time to capture the baseline HEAD + installer to kick off
await new Promise((r) => setTimeout(r, 3000));

// 3. Installer state should exist now (may be installing or failed — but must not throw)
const statePath = process.env.HOME + "/.pi-meat/state.json";
let state = {};
try {
	if (existsSync(statePath)) {
		state = JSON.parse(readFileSync(statePath, "utf8"));
		check("state file written with install info", "install" in state);
	} else {
		check("state file written with install info", false);
	}
} catch (err) {
	check("state file written with install info", false);
	console.log("    state parse error:", err.message);
}

// 4. Baseline captured
const repoEntries = state.repos ?? {};
const repoKeys = Object.keys(repoEntries);
check("repo baseline captured", repoKeys.length > 0);
const root = repoKeys[0];
const headBefore = repoEntries[root]?.lastSeenHead;
console.log(`    repo=${root} head=${headBefore?.slice(0, 7)}`);

// 5. Make a new commit → watcher should start processing it (poke fast-path)
const { execSync } = await import("node:child_process");
try {
	execSync(
		'git config user.email t@t.co; git config user.name t; echo x >> a.txt; git add -A; git commit -qm "third change"',
		{ cwd: root },
	);
} catch (err) {
	console.log("    commit failed:", err.message);
	process.exit(1);
}
// trigger the bash fast-path poke via tool_result handler
await handlers.get("tool_result")(
	{
		toolName: "bash",
		input: { command: "git commit -m third" },
		content: [],
		isError: false,
	},
	ctx,
);

// Wait for the watcher to detect + process (meat will fail w/o API key → status "error")
await new Promise((r) => setTimeout(r, 9000));

state = {};
try {
	state = JSON.parse(readFileSync(statePath, "utf8"));
} catch (err) {
	console.log("    state re-parse error:", err.message);
}
const rs = state.repos[root];
const headAfter = rs?.lastSeenHead;
check(
	"HEAD advanced after commit",
	headBefore && headAfter && headBefore !== headAfter,
);

const commit = rs?.commits?.[headAfter];
console.log(
	`    commit state: ${JSON.stringify(commit ? { status: commit.status, err: commit.result?.error?.slice(0, 80), summary: commit.result?.summary?.slice(0, 40) } : null)}`,
);
check("new commit was processed by meat", commit !== undefined);
check(
	"processing status recorded",
	commit?.status === "processing" ||
		commit?.status === "done" ||
		commit?.status === "error",
);
// With the login-shell credential sourcing, meat should succeed when the
// user's shell profile exports credentials (OPENAI_API_KEY etc.). It only
// fails when no credentials are configured anywhere.
if (commit?.status === "done") {
	check(
		"meat produced a summary",
		typeof commit.result?.summary === "string" &&
			commit.result.summary.length > 0,
	);
} else {
	check(
		"meat failure captured (no credentials configured)",
		commit?.status === "error" && typeof commit.result?.error === "string",
	);
}

const failed = checks.filter(([, ok]) => !ok);
console.log(
	`\n${checks.length - failed.length}/${checks.length} checks passed`,
);
if (failed.length > 0) {
	console.log("Failed:", failed.map(([n]) => n).join(" | "));
	process.exit(1);
}
console.log("ALL CHECKS PASSED");
