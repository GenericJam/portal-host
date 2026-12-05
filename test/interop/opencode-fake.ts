/**
 * A stand-in model for the opencode interop check, so no API key is needed:
 * an OpenAI-compatible `/v1/chat/completions` (streamed) that opencode reaches
 * as the provider `portal-test`, model `scripted`. Its answers depend on the
 * last message:
 *
 * - a tool result: `Tool answered: <result>`;
 * - `long`: a reply that takes about a minute to stream (to abort);
 * - `slow`: a reply that takes about 3 s to stream (to steer while it runs);
 * - `ask me`: a call to opencode's `question` tool (a form);
 * - `perm`: a call to the `shell` tool, which the config makes ask first;
 * - anything else: `Echo: <message>`.
 *
 * A request without tools (a title) gets `Portal test`.
 *
 *     bun test/interop/opencode-fake.ts <port file>
 */
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

type Message = { role: string; content: unknown };

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map(c => (c?.type === "text" ? c.text : "")).join("");
	return "";
}

type Reply = { text: string; ms: number } | { tool: string; args: unknown };

function reply(body: { messages: Message[]; tools?: unknown[] }): Reply {
	if (!body.tools?.length) return { text: "Portal test", ms: 0 };
	const last = body.messages.at(-1);
	if (last?.role === "tool") return { text: `Tool answered: ${text(last.content).slice(0, 200)}`, ms: 0 };
	const said = text(last?.content).trim();
	// opencode may wrap the user's words (steering, reminders): the last line is theirs.
	const words = said.split("\n").at(-1)?.trim() ?? said;
	if (words === "long") return { text: `${"word ".repeat(600)}end`, ms: 100 };
	if (words === "slow") return { text: `${"slow ".repeat(30)}done`, ms: 100 };
	if (words === "ask me") {
		return {
			tool: "question",
			args: {
				questions: [
					{
						header: "Color",
						question: "Pick a color",
						options: [
							{ label: "Red", description: "warm" },
							{ label: "Blue", description: "cool" },
						],
					},
				],
			},
		};
	}
	if (words === "perm") return { tool: "shell", args: { command: "echo portal-perm", description: "Echo a word" } };
	return { text: `Echo: ${words}`, ms: 20 };
}

const chunk = (delta: unknown, finish: string | null = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const server = createServer((req, res) => {
	let raw = "";
	req.on("data", b => (raw += b));
	req.on("end", async () => {
		if (!req.url?.endsWith("/chat/completions")) {
			res.writeHead(404).end();
			return;
		}
		const body = JSON.parse(raw);
		const r = reply(body);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		let closed = false;
		res.on("close", () => (closed = true));
		res.write(chunk({ role: "assistant", content: "" }));
		if ("tool" in r) {
			res.write(
				chunk({
					tool_calls: [
						{
							index: 0,
							id: `call_${Date.now()}`,
							type: "function",
							function: { name: r.tool, arguments: JSON.stringify(r.args) },
						},
					],
				}),
			);
			res.write(chunk({}, "tool_calls"));
		} else {
			const words = r.text.split(/(?<= )/);
			for (const w of words) {
				if (closed) return;
				res.write(chunk({ content: w }));
				if (r.ms > 0) await sleep(r.ms);
			}
			res.write(chunk({}, "stop"));
		}
		res.write(
			`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
		);
		res.end("data: [DONE]\n\n");
	});
});

server.listen(0, "127.0.0.1", () => {
	const address = server.address();
	if (address && typeof address === "object") writeFileSync(process.argv[2], String(address.port));
});
