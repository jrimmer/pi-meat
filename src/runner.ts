import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { MeatResult } from "./state";

export interface RunMeatOptions {
	/** Absolute path to the meat binary, or "meat" to resolve via PATH. */
	bin: string;
	/** Repo root to run meat in. */
	cwd: string;
	/** Commit revision to summarize. Omit to use HEAD. */
	revision?: string;
	/** Bypass meat's own ~/.meat cache (still writes through). */
	noCache?: boolean;
	timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Does the current pi process already carry LLM credentials in its env?
 * If not, meat spawned directly would fail with "no OpenAI credentials".
 * This happens when pi started before the credentials were exported (e.g.
 * added to ~/.zshrc after pi launched) — the login shell re-sources them.
 */
function piEnvHasCredentials(): boolean {
	return Boolean(
		process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY,
	);
}

/**
 * Login shell to re-source the user's shell profile exports through.
 *
 * The LLM credentials are exported in ~/.zshrc, so prefer zsh on macOS
 * (always present) over whatever $SHELL points at; on other POSIX shells
 * fall back to $SHELL so bash ~/.bashrc exports still work.
 */
function loginShell(): string | undefined {
	if (process.platform === "win32") return undefined;
	if (process.platform === "darwin" && existsSync("/bin/zsh")) {
		return "/bin/zsh";
	}
	return process.env.SHELL || undefined;
}

/**
 * Spawn `meat -json <rev>` (via the login shell when needed) and resolve to
 * a structured result.
 *
 * When pi's own env has no OpenAI/Anthropic key (e.g. pi predates the
 * ~/.zshrc exports), the child is launched through `zsh -lic` so the login
 * shell sources ~/.zshrc / ~/.zprofile and meat inherits the credentials
 * on every run — no pi restart required. `exec "$0" "$@"` replaces the
 * shell with meat itself, preserving pid/stdio/kill semantics.
 *
 * The child is spawned detached (own process group) so it survives pi
 * exiting; meat writes its own ~/.meat cache before printing, so a run
 * interrupted by a pi restart is cheaply recoverable on the next session.
 */
export async function runMeat(opts: RunMeatOptions): Promise<MeatResult> {
	const args = ["-json"];
	if (opts.noCache) args.push("-no-cache");
	if (opts.revision) args.push(opts.revision);

	// When pi's env has no credentials, re-source them via the login shell.
	if (!piEnvHasCredentials()) {
		const shell = loginShell();
		if (shell) {
			const viaShell = await spawnCollect(
				shell,
				["-lic", 'exec "$0" "$@"', opts.bin, ...args],
				opts,
			);
			if (!viaShell.spawnFailed) return viaShell; // success or meat-level error
			// Shell itself could not spawn (ENOENT) — fall through to a direct
			// spawn so the real error surfaces instead of a confusing one.
		}
	}
	return spawnCollect(opts.bin, args, opts);
}

interface SpawnOutcome extends MeatResult {
	/** True when the binary could not be spawned at all (ENOENT etc.). */
	spawnFailed: boolean;
}

/** Spawn one command and collect its output into a MeatResult. */
function spawnCollect(
	bin: string,
	args: string[],
	opts: RunMeatOptions,
): Promise<SpawnOutcome> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(bin, args, {
				cwd: opts.cwd,
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
			child.unref();
		} catch (err) {
			resolve({ spawnFailed: true, error: friendlySpawnError(bin, err) });
			return;
		}

		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) child.kill("SIGKILL");
		}, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ spawnFailed: true, error: friendlySpawnError(bin, err) });
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				try {
					const json = JSON.parse(stdout) as {
						summary?: string;
						smart_diff?: string;
						input_tokens?: number;
						output_tokens?: number;
						elision?: string;
					};
					resolve({
						spawnFailed: false,
						summary: json.summary ?? "",
						smartDiff: json.smart_diff ?? "",
						inputTokens: json.input_tokens,
						outputTokens: json.output_tokens,
						elision: json.elision,
						at: Date.now(),
					});
				} catch {
					resolve({
						spawnFailed: false,
						error: `unexpected output from meat:\n${stdout.slice(0, 1000) || "(empty)"}`,
					});
				}
			} else {
				resolve({
					spawnFailed: false,
					error: (stderr.trim() || `meat exited with code ${code}`).slice(
						0,
						2000,
					),
				});
			}
		});
	});
}

function friendlySpawnError(bin: string, err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	if (/ENOENT/.test(msg)) {
		return `meat is not installed or not on PATH (tried "${bin}"). Run /meat install (requires the Go toolchain).`;
	}
	return `failed to run meat (${bin}): ${msg}`;
}

export function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((l) => l.trim())
			.find((l) => l.length > 0) ?? text.slice(0, 200)
	);
}
