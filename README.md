# portal-host

The computer side of [Portal](https://github.com/GenericJam/portal), for [omp](https://github.com/can1357/oh-my-pi),
[pi](https://github.com/earendil-works/pi) and [opencode](https://github.com/anomalyco/opencode) (OpenCode 2): pair your
phone with this computer once, then open its omp, pi and opencode sessions from Portal on the phone, resume saved ones, start new ones, and get a notification when a session finishes or needs
you.

One package serves all three agents. It is an omp plugin, a pi package and an opencode plugin, runs on macOS and Linux, and needs nothing else:
omp's built-in Bun runs it, or Node 22.19 or later (what pi runs on) on a computer without omp. It keeps working with
phones already paired with Portal's Elixir host or with the omp-only `omp-portal` plugin: same pairing file, same
protocol.

## Install

With omp:

```sh
omp plugin install github:GenericJam/portal-host
```

With pi:

```sh
pi install git:github.com/GenericJam/portal-host
```

With opencode (OpenCode 2, npm `@opencode/cli`; OpenCode 1, `opencode-ai`, isn't supported):

```sh
opencode plugin add github:GenericJam/portal-host#main
```

(`#main` follows the branch: opencode updates the plugin on its own. Without it, it stays on the version installed.)

With several agents, install it in each: each agent loads its own part, and they share one pairing and one host.

Then, in omp, pi or opencode:

```
/portal pair
/portal host install
```

1. `/portal pair` shows a QR code. In Portal on the phone, tap **pair** and scan it (or scan it with the phone's camera).
   Check that the phone shows the same four check words as the computer before it pairs.
2. `/portal host install` runs the Portal host now and at every login (a macOS LaunchAgent, or a systemd user unit on
   Linux). The host is what serves this computer's sessions to the phone: one host serves the omp, pi and opencode
   sessions. It runs with omp when omp is installed, else with the Bun running the command (opencode's own binary),
   else with Node.

That's all. The phone now lists this computer's omp, pi and opencode sessions, each marked with its agent, and can
start any of them.

## What sharing means

Phones can only open a session that shares itself: a session hosts a sealed room on a relay, and the host gives its
link only to your paired phones, sealed in this computer's directory room.

**pi sessions share themselves automatically while this computer is paired** (while `~/.config/portal/mac_host.json`
exists). Every interactive pi session (and every `--mode rpc` one) opens its room on Portal's relay
(`wss://relay.genericjam.com`) as it starts; one-shot runs (`pi -p`, `--mode json`) don't. A session paired from inside
pi starts sharing at once. `/new`, `/resume` and `/fork` close the room (the phones get "session ended") and open a new
one for the new session. Remove the pairing (or `pi remove git:github.com/GenericJam/portal-host`) and pi sessions started after that don't share themselves.

**omp sessions share themselves through omp's Collab.** `/portal pair` and `/portal host install` turn on omp's
`collab.autoStart: control` (in your omp config) and say so: every new interactive omp session then shares itself
through `collab.relayUrl` as it starts, without `/collab`.

- Sessions already running don't pick it up. In the omp session you ran `/portal pair` from, Portal puts `/collab` in
  the composer: press Enter to share it now. Restart (or run `/collab` in) any other running session.
- While this computer is paired, the omp plugin keeps the setting on: if it finds it off when omp starts, it turns it on
  and tells you once.
- `/portal host uninstall` offers to put back the value it replaced (`--restore-autostart` does it without asking,
  `--keep-autostart` keeps it). After a restore the plugin leaves the setting alone until the next `/portal pair` or
  `/portal host install`.
- A project config (`.omp/config.yml`) or the environment can still turn it off for some sessions; `/portal pair` and
  `/portal status` tell you when that happens.

**opencode sessions need no sharing step.** OpenCode 2 runs every session in one background server per user (the one
your terminal UI, `opencode run` and the desktop app all talk to). The host finds it through
`~/.local/state/opencode/service.json` (starting it with `opencode service start` when it isn't running), and hosts each
session's room itself on Portal's relay (`wss://relay.genericjam.com`): every running session is listed live, the others
are offered as saved ones, and a phone that opens one doesn't start any process: the server runs it. What the opencode
user sees:

- the phone's prompts and answers appear in the session as if typed in the terminal UI (a prompt sent while a run
  streams is steered in at the next step);
- permission requests (`ask` rules in opencode's `permissions`) go to the phone too, as _Allow once_, _Allow always_
  (saved for the project, as in the terminal) and _Reject_ (which, as in opencode, rejects every request waiting in that
  session); the first answer wins, and one given in the terminal takes the question off the phone;
- the `question` tool's forms are asked on the phone field by field: options (or _Type an answer…_), Yes/No, numbers,
  and several options typed comma-separated. Dismissing one on the phone dismisses the form. Sign-ins (`external`
  fields) are only answered on the computer;
- a subagent's requests are asked in its parent session's room;
- sessions of a private server (`opencode --standalone`, an ad-hoc `opencode serve`, `service set disabled true`) aren't
  seen: set `PORTAL_OPENCODE_URL` (and `OPENCODE_SERVER_PASSWORD`) to point the host at one.

What a phone can do in a shared session of any agent: read it, prompt (steering a running turn), stop a run, and
answer the questions the session asks (selects and confirms, text inputs). In pi those are the questions extensions ask
through `ctx.ui.select`, `confirm`, `input` and `editor`: the first answer, from the terminal or a phone, wins. A pi
question drawn with a custom component (`ctx.ui.custom`) can only be answered on the computer, and a pi `editor` the
phone answered stays open in the terminal until you close it there.

A slash command typed on the phone (`/name args`) runs in the session as if typed in its terminal, where the agent can
run it from outside its terminal UI; a `/word` the agent has no command for goes to the model as text, as before:

- **pi**: extension commands, prompt templates and skills (`/skill:name`) run as commands. One sent while a run streams
  waits for the run to end (the phone is told), then runs, and prompts sent after it wait behind it. Stopping the run
  (Esc, the phone's Stop, `/new`, quitting) drops what waited, as pi's terminal does with queued messages, and says so. pi's own commands (`/model`, `/tree`, `/compact`, …) only run
  in pi's terminal UI: the phone gets a notice saying so, and nothing is sent.
- **opencode**: the server's commands, its own (`/init`, `/review`, …) and yours (`commands` in `opencode.json`,
  `.opencode/commands/*.md`), run as commands, steered into a running turn or queued as a prompt would be. The terminal
  UI's own commands aren't the server's: they go to the model as text. A command that fails is a notice on the phone (one opencode takes more than 15 s to start may still be running).
- **omp**: slash commands go to the model as text for now; running them needs a change in omp's Collab (pending
  upstream).

## Commands

The same in omp, pi and opencode.

| Command                                       | What it does                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/portal pair`                                | Shows the pairing QR and check words. Makes the pairing the first time; the same code after.                                 |
| `/portal pair --name "Studio"`                | The name the phone shows (default: the computer's name).                                                                     |
| `/portal pair --new`                          | A new pairing: phones paired before must pair again. Use it if the code leaked.                                              |
| `/portal pair --relay wss://relay.example`    | Another relay than omp's `wss://my.omp.sh` for the directory room: a new room, phones pair again.                            |
| `/portal pair --fallback wss://other.example` | A fallback relay (repeat, at most 3): the host holds the room there too, the phone moves to it while the main relay is down. |
| `/portal pair --no-fallback`                  | No fallback relays.                                                                                                          |
| `/portal pair --text`                         | Also shows the pairing code as text (only when you ask: it is a secret).                                                     |
| `/portal status`                              | Paired or not, the host, phones registered for pushes, the push route, omp's `collab.autoStart`, pi, Rex.                    |
| `/portal host start` / `stop`                 | Runs or stops the host (through the login service when installed).                                                           |
| `/portal host install` / `uninstall`          | Runs the host at every login, or not any more.                                                                               |

The QR only ever appears on screen, in an overlay (in opencode, a dialog: Esc closes it, then what pairing said shows):
it is not written to the session or sent to the model. On a machine
without the agent's terminal UI at hand (over SSH, say), the same commands run in a terminal:

```sh
BUN_BE_BUN=1 omp ~/.omp/plugins/node_modules/portal-host/src/cli.ts pair          # installed with omp
node ~/.pi/agent/git/github.com/GenericJam/portal-host/src/cli.ts pair           # installed with pi
```

## Sessions the phone starts

When you resume a saved session or start a new one from the phone (choosing the agent when the computer has several), the
host starts that agent for it. opencode's server runs it already: the host only opens its room (and, when Rex runs, a
tab with `opencode <folder> --session <id>` so you can watch it). A new opencode session is listed under the id the
phone gave it while the host runs. omp and pi run:

- **in Rex**, when a Rex server is running: a new tab of the Rex session `portal`, in the background, like a tab you
  opened yourself;
- otherwise **headless**: the agent's interactive mode in a terminal the host keeps in the background, with your login
  shell's environment (so it sees the same PATH and API keys). It lives as long as the host does: `/portal host stop`, a
  reinstall or a logout ends it, and the session is then in the phone's list of saved sessions, ready to resume.

Either way the session shares itself and the phone joins it. Saved sessions are read from where each agent keeps them:
omp's `~/.omp/agent/sessions`, pi's `~/.pi/agent/sessions` (or pi's `PI_CODING_AGENT_SESSION_DIR`, its `sessionDir`
setting, or `PI_CODING_AGENT_DIR`).

## Notifications

The host tells the phone when a session finishes a run (`done`), waits for you (`input`), or when the agent asks to
notify you (`notify_phone`). With Portal closed, it sends a push notification through Portal's push relay
(`https://genericjam.com/portal/push`).

opencode's `done` and `input` notices come from its server's events, as they happen. Agents in omp, pi and opencode get
a `notify_phone` tool once this computer is paired and a phone registered for pushes (open
Portal on the phone once). Ask the agent to "ping me on my phone when you're done". If the host isn't running, the tool
tells the agent the note won't go out, instead of losing it.

`PORTAL_PUSH_RELAY=off` turns pushes off (the phone still hears about everything while Portal is open).
`PORTAL_PUSH_RELAY=<url>` uses another push relay.

## Privacy

- **The relays** (`wss://my.omp.sh` or yours for the directory room and omp sessions, `wss://relay.genericjam.com` for
  pi and opencode sessions) only pass sealed frames between this computer and the phones: everything is encrypted end to end
  (AES-256-GCM) with the room's key, which only this computer and your paired phones hold. A relay sees room ids, frame
  sizes and timing.
- **The push relay** sees, in transit, the notification it delivers (the session's title and a short text such as
  "finished" or the agent's note, the computer's name) and the phone's push token. It keeps neither.
- **The pairing code is a secret.** Whoever holds it can open every shared session on this computer, with its tools. It
  lives in `~/.config/portal/mac_host.json`, readable by you only. If it leaks, run `/portal pair --new`.
- **A session's link is a secret too.** A pi session keeps its link in memory and gives it only to the host, over a Unix
  socket in a directory only you can read (`~/.config/portal/pi-run/`); it is never written to disk.
- **opencode's server password.** The host reads it from opencode's own registration file
  (`~/.local/state/opencode/service.json`, readable by you only) and holds it in memory only: it never logs it, writes
  it anywhere or records it in the login service. It talks to opencode's server only at the URL in that file (on this
  computer). Whoever holds that password controls every opencode session, as with opencode itself.
- An opencode session's link never leaves the host's memory but sealed in the directory room.
- The host's log never holds the pairing code, room keys, session links, push tokens or opencode's password.

## Update

```sh
omp plugin upgrade portal-host     # omp
pi update git:github.com/GenericJam/portal-host     # pi
```

opencode updates a `#main` install by itself (at start and every 24 hours). Each version lands in a directory of its own,
so the host's login service is left on the old one: `/portal status` says so (and opencode shows a warning).

Then restart the agent and run `/portal host install` to restart the host on the new code. Sessions the phone started
in the background end with the old host; resume them from the phone.

## Uninstall

```
/portal host uninstall --restore-autostart
```

```sh
omp plugin uninstall portal-host
pi remove git:github.com/GenericJam/portal-host
opencode plugin remove github:GenericJam/portal-host#main
rm -rf ~/.config/portal   # forget the pairing too (phones then show this computer as offline)
```

## For agents

Setting Portal up for the user:

1. Install for each agent the user has: `omp plugin install github:GenericJam/portal-host`,
   `pi install git:github.com/GenericJam/portal-host`, `opencode plugin add github:GenericJam/portal-host#main`, then
   restart the agent (or ask the user to).
2. Ask the user to run `/portal pair` in the agent's terminal UI and scan the QR in Portal on their phone. Never ask
   for, print or log the pairing code (`--text`); it gives full control of this computer's sessions.
3. Run `/portal host install` (or ask the user to), then `/portal status` to confirm: paired, host running, omp's
   `collab.autoStart: control` when omp is installed, pi sessions sharing themselves when pi is, opencode's sessions
   shared by the host when opencode is.
4. Tell the user that omp sessions already running share themselves after a restart (or `/collab`); pi sessions started
   before pairing share themselves once restarted (or after `/portal pair` in them).

Use `notify_phone` only when the user asked to be notified, when a long task finished and they may be away, or when
you need their answer. One or two plain sentences.

## Environment

| Variable                                              | Default                              | Meaning                                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `PORTAL_HOST_CONFIG`                                  | `~/.config/portal/mac_host.json`     | The pairing (push tokens and state files live beside it).                                                                                |
| `PORTAL_RELAY`                                        | `wss://my.omp.sh`                    | The relay for the next pairing.                                                                                                          |
| `PORTAL_RELAY_FALLBACK`                               | none                                 | Fallback relays for the next pairing (comma-separated).                                                                                  |
| `PORTAL_PI_RELAY`                                     | `wss://relay.genericjam.com`         | The relay pi and opencode sessions are shared on.                                                                                        |
| `PORTAL_OPENCODE`                                     | `opencode` on the PATH               | The opencode the host runs (`service start`, Rex tabs).                                                                                  |
| `PORTAL_OPENCODE_URL`                                 | the shared service's URL             | Another opencode server; its password from `OPENCODE_SERVER_PASSWORD` or `OPENCODE_PASSWORD` (never recorded by `/portal host install`). |
| `PORTAL_PUSH_RELAY`                                   | `https://genericjam.com/portal/push` | The push relay, or `off`.                                                                                                                |
| `PORTAL_NOTIFY_DIR`                                   | `~/.config/portal/notify`            | Where `notify_phone` leaves notes for the host.                                                                                          |
| `PORTAL_OMP` / `PORTAL_PI` / `PORTAL_REX`             | `omp` / `pi` / `rex` on the PATH     | The omp, pi and rex the host runs.                                                                                                       |
| `PORTAL_OMP_SESSIONS`                                 | `~/.omp/agent/sessions`              | Where omp saves sessions.                                                                                                                |
| `PORTAL_PI_SESSIONS`                                  | pi's sessions directory              | Where pi saves sessions, when pi runs with `--session-dir`.                                                                              |
| `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` | `~/.pi/agent` / its `sessions/`      | pi's own: where pi keeps its sessions.                                                                                                   |
| `PORTAL_PI_RUN`                                       | `~/.config/portal/pi-run`            | Where live pi sessions register themselves for the host.                                                                                 |
| `SHELL`                                               | your login shell                     | Whose environment headless sessions get.                                                                                                 |
| `PORTAL_PUSH_DIR`                                     | `~/.config/portal/push`              | The Elixir host's FCM/APNs credentials; this host only notes they exist.                                                                 |

`/portal host install` records the ones that are set, with your PATH, in the login service. Install again after
changing them.

The host trusts the operating system's certificate store as well as the bundled one, so it works behind TLS inspection
(Cloudflare WARP and the like).

## Coming from omp-portal or Portal's Elixir host

This package is the omp-only `omp-portal` plugin, renamed (GitHub redirects the old URL) and extended to pi. It reads
the same files and installs the same login service (`com.genericjam.omp-portal`, `omp-portal-host.service`), so
`/portal host install` replaces the old one. Switch with
`omp plugin uninstall omp-portal && omp plugin install github:GenericJam/portal-host`, then `/portal host install`.

It also reads the Elixir host's `~/.config/portal/mac_host.json`, `push_tokens.json` and `notify/` spool: phones paired
with `mix portal.pair` keep working. Stop the Elixir host first (`mix portal.host --uninstall` if it runs at login):
only one host may serve a pairing. While an Elixir host serves it, this host refuses to start (it exits, logging why;
the login service tries again every 30 s, so it takes over once the Elixir host stops). What only the Elixir host does:
push with this computer's own FCM/APNs credentials (`~/.config/portal/push/`). This host always pushes through the push
relay.

## Development

```sh
BUN_BE_BUN=1 omp install
BUN_BE_BUN=1 omp test             # or: bun test
BUN_BE_BUN=1 omp x tsc --noEmit && BUN_BE_BUN=1 omp x tsc --noEmit -p tsconfig.node.json
test/interop/run.sh               # Portal's Elixir phone client against this host and a stand-in omp
test/interop/run-pi.sh            # ... and against a real pi with a stand-in model (needs npm)
test/interop/run-opencode.sh      # ... and against a real OpenCode 2 server with a stand-in model (needs npm, Node, Bun)
```

The interop checks need Elixir, a portal checkout and portal-relay. See [AGENTS.md](AGENTS.md).

## License

MIT. `words/bip39_english.txt` is the BIP39 English word list
([bitcoin/bips](https://github.com/bitcoin/bips/blob/master/bip-0039/english.txt)), which spells the check words.
