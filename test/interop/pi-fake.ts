/**
 * A stand-in model for the pi interop check, so no API key is needed: pi's
 * own faux provider (`portal-test/scripted`), whose answers depend on the
 * last user message:
 *
 * - `long`: a reply that takes about a minute to stream (to abort);
 * - `ask me`: a call to the `portal_test_confirm` tool, which asks
 *   `ctx.ui.confirm`, then a reply saying what the answer was;
 * - anything else: `Echo: <message>`.
 *
 * And an extension command, `/portal-test-cmd <words>`, which prompts
 * `Command said <words>`.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";

type Message = { role: string; content: unknown };

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map(c => (c?.type === "text" ? c.text : "")).join("");
	return "";
}

function reply(context: { messages: Message[] }) {
	const last = context.messages.at(-1);
	if (last?.role === "toolResult") return fauxAssistantMessage(`Confirm answered: ${text(last.content)}`);
	const user = [...context.messages].reverse().find(m => m.role === "user");
	const said = text(user?.content).trim();
	if (said === "long") return fauxAssistantMessage(`${"word ".repeat(6000)}end`);
	if (said === "ask me") return fauxAssistantMessage(fauxToolCall("portal_test_confirm", {}), { stopReason: "toolUse" });
	return fauxAssistantMessage(`Echo: ${said}`);
}

export default function (pi: {
	registerProvider(provider: unknown): void;
	registerTool(tool: unknown): void;
	registerCommand(name: string, command: { description: string; handler(args: string): Promise<void> }): void;
	sendUserMessage(text: string): void;
}) {
	const faux = fauxProvider({ provider: "portal-test", models: [{ id: "scripted" }], tokensPerSecond: 100 });
	faux.setResponses(Array.from({ length: 200 }, () => reply as never));
	pi.registerProvider(faux.provider);
	pi.registerCommand("portal-test-cmd", {
		description: "Interop: a command the phone runs",
		handler: async args => pi.sendUserMessage(`Command said ${args}`),
	});
	pi.registerTool({
		name: "portal_test_confirm",
		label: "Confirm",
		description: "Asks the user to confirm.",
		parameters: Type.Object({}),
		async execute(
			_id: string,
			_params: unknown,
			_signal: unknown,
			_onUpdate: unknown,
			ctx: { ui: { confirm(t: string, m: string): Promise<boolean> } },
		) {
			const yes = await ctx.ui.confirm("Proceed?", "Interop confirm");
			return { content: [{ type: "text", text: String(yes) }], details: {} };
		},
	});
}
