/**
 * Dev-time type stubs for the pi host packages.
 *
 * The pi-lens LSP tsserver runs TypeScript 4.9.5, which cannot resolve the
 * real host packages (@earendil-works/* are ESM with .ts-extension specifiers
 * in their d.ts). These stubs cover exactly what pi-meat uses; the real types
 * are provided by pi itself at runtime (extensions load via jiti, no type
 * checking) and by the host packages for modern tooling.
 */

/** Minimal Theme surface used by pi-meat. */
export interface Theme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** The `tui` argument received by ctx.ui.custom() factories. */
export interface CustomTui {
	terminal: { rows: number };
	requestRender(force?: boolean): void;
}

/** Component returned by ctx.ui.custom() factories (pi-tui Component). */
export interface CustomComponent {
	dispose?(): void;
}

export interface ExtensionUI {
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
	setWidget(
		key: string,
		content: string[] | undefined,
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): void;
	custom<T>(
		factory: (
			tui: CustomTui,
			theme: Theme,
			keybindings: unknown,
			done: (result: T) => void,
		) => CustomComponent | Promise<CustomComponent>,
		options?: { overlay?: boolean },
	): Promise<T>;
}

export interface ExtensionContext {
	mode: "tui" | "rpc" | "json" | "print";
	hasUI: boolean;
	cwd: string;
	ui: ExtensionUI;
}

export interface ExtensionCommandContext extends ExtensionContext {}

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
}

export interface ExtensionAPI {
	on(
		event: string,
		handler: (event: any, ctx: ExtensionContext) => Promise<unknown> | unknown,
	): void;
	registerCommand(
		name: string,
		options: {
			description?: string;
			handler: (
				args: string | undefined,
				ctx: ExtensionCommandContext,
			) => Promise<unknown> | unknown;
		},
	): void;
	registerShortcut(
		shortcut: string,
		options: {
			description?: string;
			handler: (ctx: ExtensionCommandContext) => Promise<unknown> | unknown;
		},
	): void;
	exec(
		command: string,
		args: string[],
		options?: { cwd?: string; timeout?: number },
	): Promise<ExecResult>;
}
