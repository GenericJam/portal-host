/**
 * Portal for opencode, the server part of the plugin (OpenCode 2:
 * `opencode plugin add github:GenericJam/portal-host`): the `notify_phone`
 * tool, offered while this computer is paired with a phone that takes
 * pushes. `/portal` is the terminal part's (`tui.tsx`).
 *
 * Sharing needs nothing here: the directory host hosts every session of
 * opencode's background server itself (`bridge.ts`).
 */
import { notifyBlocker } from "../commands.ts";
import { DESCRIPTION, notifyPhone } from "../notify.ts";
import type { ServerPlugin } from "./plugin-api.ts";

const plugin: ServerPlugin = {
	id: "portal",
	async setup(ctx) {
		// Only agents on a computer that can reach a phone see the tool.
		if (notifyBlocker() !== undefined) return;
		await ctx.tool.transform(editor =>
			editor.add({
				name: "notify_phone",
				description: DESCRIPTION,
				input: {
					type: "object",
					properties: {
						message: { type: "string", description: "What to tell the user: what finished, or what you need from them" },
						title: { type: "string", description: "Optional short title; the session's title by default" },
					},
					required: ["message"],
					additionalProperties: false,
				},
				async execute(input: { message: string; title?: string }, context) {
					const { text } = await notifyPhone(input, { sid: context.sessionID, cwd: ctx.location.directory });
					return { content: text };
				},
			}),
		);
	},
};

export default plugin;
