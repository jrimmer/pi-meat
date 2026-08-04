/**
 * Dev-time type stub for @earendil-works/pi-tui — see pi-coding-agent.d.ts
 * for the rationale (pi-lens LSP runs TS 4.9.5).
 */

export interface Component {
	render(width: number): string[];
	handleInput?(data: string): void;
	wantsKeyRelease?: boolean;
	invalidate(): void;
}

export function matchesKey(data: string, keyId: string): boolean;
