/**
 * A guest's prompts into pi, as if typed in pi's terminal. A prompt that
 * names a slash command an extension can run (`pi.getCommands()`: extension
 * commands, prompt templates, skills) runs as that command
 * (`sendUserMessage` with `expandPromptTemplates`): at once while pi is
 * idle; while a run streams it waits for the run to settle (pi runs
 * commands that way only when idle), and the guest is told; prompts sent
 * after it wait behind it. A run stopped drops what waited. pi's own
 * commands (`/model`, `/tree`, …) only run in pi's terminal UI: the guest is
 * told so. Any other prompt, an unknown `/word` too, goes to the model.
 */
import type { ExtensionAPI, Json } from "./api.ts";
import { type Tell, slashCommand } from "./collab.ts";

/** pi's own commands (pi 1.8, `BUILTIN_SLASH_COMMANDS`): its interactive mode runs them, ahead of any extension's. */
export const PI_BUILTIN: Readonly<Record<string, true>> = {
	settings: true,
	model: true,
	tree: true,
	thinking: true,
	"scoped-models": true,
	export: true,
	import: true,
	share: true,
	bug: true,
	copy: true,
	name: true,
	session: true,
	changelog: true,
	hotkeys: true,
	fork: true,
	clone: true,
	trust: true,
	login: true,
	logout: true,
	new: true,
	compact: true,
	resume: true,
	reload: true,
	quit: true,
};

/** A prompt held until the run settles: a command, or a prompt sent after one. */
interface Held {
	content: string | Json[];
	/** The command's name; undefined for a prompt held behind one. */
	command?: string;
	tell: Tell;
}

export class Prompts {
	#pi: Pick<ExtensionAPI, "getCommands" | "sendUserMessage">;
	#held: Held[] = [];

	constructor(pi: Pick<ExtensionAPI, "getCommands" | "sendUserMessage">) {
		this.#pi = pi;
	}

	/** A guest's prompt; `busy` while a run streams. */
	send(text: string, images: Json[] | undefined, followUp: boolean, busy: boolean, tell: Tell): void {
		const content = images ? [{ type: "text", text }, ...images] : text;
		const command = slashCommand(text);
		if (command && Object.hasOwn(PI_BUILTIN, command.name)) {
			tell("error", `/${command.name} is one of pi's own commands: it only runs in pi's terminal.`);
			return;
		}
		const known = command && this.#pi.getCommands().some(c => c.name === command.name) ? command.name : undefined;
		// While a command waits, what comes after it waits too, so the two reach pi in the order sent.
		if (busy && (known || this.#held.length > 0)) {
			this.#held.push({ content, command: known, tell });
			const waiting = known ?? this.#held.find(h => h.command)?.command;
			tell(
				"info",
				known
					? `/${known} runs when pi's current run ends.`
					: `This prompt waits for /${waiting}, sent before it: it goes after it, when pi's current run ends.`,
			);
			return;
		}
		if (known) {
			this.#pi.sendUserMessage(content, { expandPromptTemplates: true });
			return;
		}
		this.#pi.sendUserMessage(content, busy ? { deliverAs: followUp ? "followUp" : "steer" } : undefined);
	}

	/**
	 * The run settled (`agent_settled`): what waited goes, in order. pi holds
	 * what is sent while it settles, then runs each in turn, the run it starts
	 * included. A run stopped (Esc, the phone's Stop, or pi ending the session:
	 * `/new`, `/resume`, `/fork`, quitting) drops it instead, as pi's terminal
	 * takes back the messages queued, and each guest is told.
	 */
	settled(aborted: boolean): void {
		for (const held of this.#held.splice(0)) {
			if (!aborted) this.#pi.sendUserMessage(held.content, held.command ? { expandPromptTemplates: true } : undefined);
			else if (held.command) held.tell("info", `/${held.command} didn't run: the run it waited for was stopped.`);
			else held.tell("info", "A prompt that waited for a command wasn't sent: the run was stopped.");
		}
	}
}
