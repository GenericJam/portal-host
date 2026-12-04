/**
 * The part of omp's extension API this plugin uses (`@oh-my-pi/pi-coding-agent`'s
 * `ExtensionAPI`), declared here so the plugin type-checks without that package.
 */

export interface Rows {
	render(width: number): string[];
	handleInput?(data: string): void;
	dispose?(): void;
}

export interface UI {
	notify(message: string, level?: "info" | "warning" | "error"): void;
	confirm(title: string, message: string): Promise<boolean>;
	setEditorText?(text: string): void;
	getEditorText?(): string;
	custom?<T>(
		factory: (ui: { requestRender(): void }, theme: unknown, keybindings: unknown, done: (value: T) => void) => Rows,
		options?: { overlay?: boolean },
	): Promise<T | undefined>;
}

export interface Context {
	ui: UI;
	hasUI: boolean;
	mode: "tui" | "rpc" | "json" | "print";
	cwd: string;
	agent: { kind: "main" | "sub" };
	sessionManager: { getSessionId(): string };
}

export interface ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
}

export interface Zod {
	object(shape: Record<string, unknown>): unknown;
	string(): { describe(text: string): unknown; optional(): { describe(text: string): unknown } };
}

export interface ExtensionAPI {
	zod: Zod;
	pi: { settings: unknown };
	setLabel(label: string): void;
	registerCommand(name: string, command: { description: string; handler(args: string, ctx: Context): Promise<void> }): void;
	registerTool(tool: {
		name: string;
		label: string;
		description: string;
		parameters: unknown;
		execute(
			id: string,
			params: { message: string; title?: string },
			signal: unknown,
			onUpdate: unknown,
			ctx: Context,
		): Promise<ToolResult>;
	}): void;
	on(event: "session_start", handler: (event: unknown, ctx: Context) => Promise<void>): void;
	sendMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			excludeFromContext?: boolean;
			attribution?: "user" | "agent";
		},
		options?: { triggerTurn?: boolean },
	): void;
}
