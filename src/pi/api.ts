/**
 * The part of pi's extension API (`@earendil-works/pi-coding-agent` 1.8,
 * `ExtensionAPI`) this package uses, declared here so it type-checks without
 * that package.
 */

export type Json = Record<string, unknown>;

/** A session entry, as pi saves it (`type`, `id`, `parentId`, `timestamp` and its own fields). */
export type PiEntry = Json & { type: string; id?: string; parentId?: string | null; timestamp?: string };

export interface DialogOptions {
	signal?: AbortSignal;
	timeout?: number;
}

export interface Component {
	render(width: number): readonly string[];
	handleInput?(data: string): void;
	invalidate(): void;
}

export interface UI {
	select(title: string, options: string[], opts?: DialogOptions): Promise<string | undefined>;
	confirm(title: string, message: string, opts?: DialogOptions): Promise<boolean>;
	input(title: string, placeholder?: string, opts?: DialogOptions): Promise<string | undefined>;
	editor(title: string, prefill?: string): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	custom<T>(
		factory: (tui: { requestRender(): void }, theme: unknown, keybindings: unknown, done: (result: T) => void) => Component,
		options?: { overlay?: boolean },
	): Promise<T>;
}

export interface SessionManager {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	getSessionName(): string | undefined;
	getCwd(): string;
	getHeader(): { type: "session"; id: string; timestamp: string; cwd: string } | null;
	getBranch(fromId?: string): PiEntry[];
}

export interface Model {
	id: string;
	name?: string;
	provider: string;
	contextWindow?: number;
}

export interface Context {
	ui: UI;
	mode: "tui" | "rpc" | "json" | "print";
	hasUI: boolean;
	cwd: string;
	sessionManager: SessionManager;
	model: Model | undefined;
	isIdle(): boolean;
	abort(): void;
	hasPendingMessages(): boolean;
	getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
}

export interface ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: Json;
}

/** pi's events this package listens to, by name, with the fields it reads. */
export interface Events {
	session_start: { reason: "startup" | "reload" | "new" | "resume" | "fork" };
	session_shutdown: { reason: "quit" | "reload" | "new" | "resume" | "fork" };
	session_info_changed: { name: string | undefined };
	session_before_compact: Json;
	session_compact: { willRetry?: boolean };
	session_compact_failed: { error?: string; errorMessage?: string };
	session_tree: Json;
	agent_start: Json;
	agent_settled: { aborted: boolean };
	turn_end: Json;
	message_start: { message: Json };
	message_update: { message: Json };
	message_end: { message: Json };
	tool_execution_start: { toolCallId: string; toolName: string; args: unknown };
	tool_execution_update: { toolCallId: string; toolName: string; args: unknown; partialResult: unknown };
	tool_execution_end: { toolCallId: string; toolName: string; result: unknown; isError: boolean };
	model_select: Json;
	thinking_level_select: Json;
	ui_prompt_start: { kind: string };
	ui_prompt_end: { kind: string };
}

export interface ExtensionAPI {
	on<E extends keyof Events>(event: E, handler: (event: Events[E] & { type: E }, ctx: Context) => unknown): void;
	registerCommand(name: string, command: { description?: string; handler(args: string, ctx: Context): Promise<void> }): void;
	registerTool(tool: {
		name: string;
		label: string;
		description: string;
		promptSnippet?: string;
		parameters: unknown;
		execute(
			toolCallId: string,
			params: { message: string; title?: string },
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: Context,
		): Promise<ToolResult>;
	}): void;
	/** A custom entry: saved, drawn by its entry renderer, never sent to the model. */
	appendEntry(customType: string, data?: unknown): void;
	registerEntryRenderer?(customType: string, renderer: (entry: { data?: unknown }) => Component | undefined): void;
	/**
	 * A user message, as typed. With `expandPromptTemplates` (and no
	 * `deliverAs`), a slash command runs: an extension command, a prompt
	 * template, a skill (`/skill:name`).
	 */
	sendUserMessage(
		content: string | Json[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): void;
	/** The slash commands `sendUserMessage` can run: extension commands, prompt templates, skills. Not pi's own (`/model`, …). */
	getCommands(): Array<{ name: string; source: "extension" | "prompt" | "skill" }>;
	getSessionName(): string | undefined;
	getThinkingLevel(): string;
}

/** TypeBox's `Type`, which pi hands its extensions (the `typebox` module). */
export interface TypeBox {
	Object(shape: Record<string, unknown>): unknown;
	String(options?: { description?: string }): unknown;
	Optional(schema: unknown): unknown;
}
