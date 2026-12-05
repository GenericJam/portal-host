/**
 * The part of OpenCode 2's plugin API (`@opencode/plugin` 2.4: its server
 * part, and `@opencode/plugin/tui`) this package uses, declared here so it
 * type-checks without that package. `Plugin.define` is the identity: a
 * plugin is the object it is given.
 *
 * The TUI part draws with OpenTUI's Solid JSX (`box`, `text`, `span`), which
 * opencode compiles when it loads the `.tsx` file.
 */

/** A tool the server part adds (`ctx.tool.transform`): its input a JSON Schema. */
export interface ToolInfo {
	name: string;
	description: string;
	input: Record<string, unknown>;
	execute(input: never, context: { sessionID: string }): Promise<{ content: string }>;
}

export interface ServerContext {
	location: { directory: string };
	tool: {
		transform(callback: (editor: { add(tool: ToolInfo): void }) => void): Promise<unknown>;
	};
}

export interface ServerPlugin {
	id: string;
	setup(ctx: ServerContext): Promise<void> | void;
}

export interface TuiCommand {
	id: string;
	title: string;
	palette?: boolean;
	slash?: { name: string; arguments?: boolean };
	run(input?: string): unknown;
}

export interface TuiContext {
	keymap: {
		layer(factory: () => { mode?: "global"; commands: TuiCommand[] }): void;
	};
	ui: {
		dialog: {
			alert(options: { title: string; message: string }): Promise<void>;
			confirm(options: { title: string; message: string }): Promise<boolean | undefined>;
			show(render: () => JSX.Element, onClose?: () => void): void;
			set(options: { size?: "medium" | "large" | "xlarge"; centered?: boolean }): void;
		};
		toast: {
			show(options: { message: string; variant?: "info" | "success" | "warning" | "error" }): void;
		};
	};
}

export interface TuiPlugin {
	id: string;
	setup(ctx: TuiContext): void;
}

declare global {
	namespace JSX {
		type Element = unknown;
		interface IntrinsicElements {
			box: { flexDirection?: "row" | "column"; paddingTop?: number; children?: unknown };
			text: { fg?: string; bg?: string; children?: unknown };
			span: { style?: { fg?: string; bg?: string }; children?: unknown };
		}
	}
}
