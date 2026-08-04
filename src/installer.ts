import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getState, saveStateSoon } from "./state";
import { firstLine } from "./runner";

export interface InstallReport {
	ok: boolean;
	binPath?: string;
	message: string;
}

/**
 * How often to re-run `go install meat.dev/cmd/meat@latest` automatically.
 * Go's module + build caches make an up-to-date reinstall take seconds.
 */
const FRESH_MS = 12 * 60 * 60 * 1000;

function pathSep(): string {
	return process.platform === "win32" ? ";" : ":";
}

/** Is `dir` listed in the current PATH (normalized)? */
export function isDirOnPath(dir: string): boolean {
	const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
	const target = norm(dir);
	return (process.env.PATH ?? "")
		.split(pathSep())
		.filter(Boolean)
		.map(norm)
		.includes(target);
}

function run(
	cmd: string,
	args: string[],
	opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			env: opts.env ?? process.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(
			() => child.kill("SIGKILL"),
			opts.timeoutMs ?? 120_000,
		);
		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			resolve({ code: -1, stdout, stderr: `spawn error: ${err.message}` });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, stdout, stderr });
		});
	});
}

async function goEnv(key: string): Promise<string | undefined> {
	const res = await run("go", ["env", key], { timeoutMs: 15_000 });
	return res.code === 0 ? res.stdout.trim() : undefined;
}

/** Default `go install` destination: $GOBIN or $GOPATH/bin. */
async function goBinDir(): Promise<string> {
	if (process.env.GOBIN) return process.env.GOBIN;
	const gopath = await goEnv("GOPATH");
	return gopath ? join(gopath, "bin") : join(homedir(), "go", "bin");
}

/** First PATH entry we can create/write, preferring home dirs. */
async function findWritablePathDir(): Promise<string | undefined> {
	const home = homedir();
	const prefs = [
		join(home, ".local", "bin"),
		join(home, ".pi", "agent", "bin"),
		join(home, "bin"),
	];
	const rest = (process.env.PATH ?? "").split(pathSep()).filter(Boolean);
	const ordered = [...prefs.filter((p) => isDirOnPath(p)), ...rest];
	for (const dir of ordered) {
		try {
			mkdirSync(dir, { recursive: true });
			accessSync(dir, constants.W_OK);
			return dir;
		} catch {
			// try the next candidate
		}
	}
	return undefined;
}

/**
 * Install the latest meat.dev CLI so that `meat` resolves from PATH.
 *
 * Runs `go install meat.dev/cmd/meat@latest` with GOBIN pointed at a PATH
 * directory when the default Go bin dir is not on PATH. Skipped automatically
 * when the binary is present and the last check was < 12h ago.
 */
export async function ensureMeatInstalled(
	opts: { force?: boolean } = {},
): Promise<InstallReport> {
	const st = getState();

	if (!opts.force) {
		const bin = st.install.binPath;
		const fresh = (st.install.lastCheckAt ?? 0) > Date.now() - FRESH_MS;
		if (bin && existsSync(bin) && fresh) {
			return {
				ok: true,
				binPath: bin,
				message: `meat already up to date (${bin})`,
			};
		}
	}

	const go = await run("go", ["version"], { timeoutMs: 15_000 });
	if (go.code !== 0) {
		const msg =
			"Go toolchain not found — install Go (https://go.dev/dl/) so the extension can install meat.dev (go install meat.dev/cmd/meat@latest)";
		st.install.lastError = msg;
		saveStateSoon();
		return { ok: false, message: msg };
	}

	const defaultGoBin = await goBinDir();
	let target = defaultGoBin;
	const notes: string[] = [];
	if (!isDirOnPath(defaultGoBin)) {
		const writable = await findWritablePathDir();
		if (writable) {
			target = writable;
			notes.push(
				`installing into ${writable} because ${defaultGoBin} is not on your PATH`,
			);
		} else {
			notes.push(
				`warning: ${defaultGoBin} is not on your PATH — add it or run /meat install`,
			);
		}
	}
	try {
		mkdirSync(target, { recursive: true });
	} catch {
		// let go install surface the failure
	}

	const res = await run("go", ["install", "meat.dev/cmd/meat@latest"], {
		env: { ...process.env, GOBIN: target },
		timeoutMs: 10 * 60 * 1000,
	});

	const binPath = join(
		target,
		process.platform === "win32" ? "meat.exe" : "meat",
	);
	if (res.code === 0 && existsSync(binPath)) {
		st.install.binPath = binPath;
		st.install.lastCheckAt = Date.now();
		st.install.lastError = undefined;
		saveStateSoon();
		const note = notes.length ? ` (${notes.join("; ")})` : "";
		return {
			ok: true,
			binPath,
			message: `installed latest meat → ${binPath}${note}`,
		};
	}

	const detail = firstLine(
		(res.stderr || res.stdout || `exit code ${res.code}`).trim(),
	);
	const msg = `go install meat failed: ${detail}`;
	st.install.lastError = msg;
	saveStateSoon();
	return { ok: false, message: msg };
}

/** Resolve the meat binary we installed, if it still exists. */
export function locateMeat(): string | undefined {
	const bin = getState().install.binPath;
	if (bin && existsSync(bin)) return bin;
	return undefined; // callers may fall back to PATH lookup ("meat")
}
