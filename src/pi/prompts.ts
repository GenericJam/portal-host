/**
 * A guest's prompts into pi, as if typed in pi's terminal. A prompt that
 * names a slash command an extension can run (`pi.getCommands()`: extension
 * commands, prompt templates, skills) runs as that command
 * (`sendUserMessage` with `expandPromptTemplates`): at once while pi is
 * idle; while a run streams it waits for the run to settle (pi runs
 * commands that way only when idle), and the guest is told. pi's own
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

export class Prompts {
	#pi: Pick<ExtensionAPI, "getCommands" | "sendUserMessage">;
	#queued: Array<string | Json[]> = [];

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
		if (command && this.#pi.getCommands().some(c => c.name === command.name)) {
			if (!busy) {
				this.#pi.sendUserMessage(content, { expandPromptTemplates: true });
				return;
			}
			this.#queued.push(content);
			tell("info", `/${command.name} runs when pi's current run ends.`);
			return;
		}
		this.#pi.sendUserMessage(content, busy ? { deliverAs: followUp ? "followUp" : "steer" } : undefined);
	}

	/**
	 * The run settled (`agent_settled`): the commands waiting run, in order.
	 * pi holds what is sent while it settles, then runs each in turn, the run
	 * it starts included.
	 */
	settled(): void {
		for (const content of this.#queued.splice(0)) this.#pi.sendUserMessage(content, { expandPromptTemplates: true });
	}
}
