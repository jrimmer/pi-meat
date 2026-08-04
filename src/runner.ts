import { spawn } from "node:child_process";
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
 * Run `meat -json <revision>` and resolve to a structured result.
 *
 * The child is spawned detached (own process group) so it survives pi
 * exiting; meat writes its own ~/.meat cache before printing, so a run
 * interrupted by a pi restart is cheaply recoverable on the next session.
 */
export function runMeat(opts: RunMeatOptions): Promise<MeatResult> {
	return new Promise((resolve) => {
		const args = ["-json"];
		if (opts.noCache) args.push("-no-cache");
		if (opts.revision) args.push(opts.revision);

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(opts.bin, args, {
				cwd: opts.cwd,
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
			child.unref();
		} catch (err) {
			resolve({ error: friendlySpawnError(opts.bin, err) });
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
			resolve({ error: friendlySpawnError(opts.bin, err) });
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
						summary: json.summary ?? "",
						smartDiff: json.smart_diff ?? "",
						inputTokens: json.input_tokens,
						outputTokens: json.output_tokens,
						elision: json.elision,
						at: Date.now(),
					});
				} catch {
					resolve({
						error: `unexpected output from meat:\n${stdout.slice(0, 1000) || "(empty)"}`,
					});
				}
			} else {
				resolve({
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
