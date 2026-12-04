# omp-portal

Portal for [omp](https://github.com/can1357/oh-my-pi): pair your phone with this computer once, then open its omp
sessions from [Portal](https://github.com/GenericJam/portal) on the phone, resume saved ones, start new ones, and get a
notification when a session finishes or needs you.

This plugin is the computer side of Portal. It runs on macOS and Linux, needs only omp (whose built-in Bun runs it), and
keeps working with phones already paired with Portal's Elixir host: same pairing file, same protocol.

## Install

```sh
omp plugin install github:GenericJam/omp-portal
```

Then, in omp:

```
/portal pair
/portal host install
```

1. `/portal pair` shows a QR code. In Portal on the phone, tap **pair** and scan it (or scan it with the phone's camera).
   Check that the phone shows the same four check words as omp before it pairs.
2. `/portal host install` runs the Portal host now and at every login (a macOS LaunchAgent, or a systemd user unit on
   Linux). The host is what serves this computer's sessions to the phone.

That's all. The phone now lists this computer's omp sessions.

## What setup changes

Phones can only open a session that shares itself through omp's Collab. So `/portal pair` and `/portal host install`
turn on omp's `collab.autoStart: control` (in your omp config) and say so: every new interactive omp session then shares
itself through `collab.relayUrl` as it starts, without `/collab`. Its link only goes to your paired phones, sealed in
this computer's directory room.

- Sessions already running don't pick it up. In the session you ran `/portal pair` from, Portal puts `/collab` in the
  composer: press Enter to share it now. Restart (or run `/collab` in) any other running session.
- While this computer is paired, the plugin keeps the setting on: if it finds it off when omp starts, it turns it on and
  tells you once.
- `/portal host uninstall` offers to put back the value it replaced (`--restore-autostart` does it without asking,
  `--keep-autostart` keeps it). After a restore the plugin leaves the setting alone until the next `/portal pair` or
  `/portal host install`.
- A project config (`.omp/config.yml`) or the environment can still turn it off for some sessions; `/portal pair` and
  `/portal status` tell you when that happens.

## Commands

| Command                                         | What it does                                                                             |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `/portal pair`                                  | Shows the pairing QR and check words. Makes the pairing the first time; the same code after. |
| `/portal pair --name "Studio"`                  | The name the phone shows (default: the computer's name).                                 |
| `/portal pair --new`                            | A new pairing: phones paired before must pair again. Use it if the code leaked.          |
| `/portal pair --relay wss://relay.example`      | Another relay than omp's `wss://my.omp.sh`: a new room, phones pair again.               |
| `/portal pair --fallback wss://other.example`   | A fallback relay (repeat, at most 3): the host holds the room there too, the phone moves to it while the main relay is down. |
| `/portal pair --no-fallback`                    | No fallback relays.                                                                      |
| `/portal pair --text`                           | Also shows the pairing code as text (only when you ask: it is a secret).                 |
| `/portal status`                                | Paired or not, the host, phones registered for pushes, the push route, `collab.autoStart`, Rex. |
| `/portal host start` / `stop`                   | Runs or stops the host (through the login service when installed).                      |
| `/portal host install` / `uninstall`            | Runs the host at every login, or not any more.                                           |

The QR only ever appears on screen: it is not written to the session or sent to the model. On a machine without omp's
terminal UI at hand (over SSH, say), the same commands run in a terminal:

```sh
BUN_BE_BUN=1 omp ~/.omp/plugins/node_modules/omp-portal/src/cli.ts pair
```

## Sessions the phone starts

When you resume a saved session or start a new one from the phone, the host starts omp for it:

- **in Rex**, when a Rex server is running: a new tab of the Rex session `portal`, in the background, like a tab you
  opened yourself;
- otherwise **headless**: an interactive omp the host keeps running in the background, with your login shell's
  environment (so it sees the same PATH and API keys). It lives as long as the host does: `/portal host stop`, a
  reinstall or a logout ends it, and the session is then in the phone's list of saved sessions, ready to resume.

Either way the session shares itself and the phone joins it.

## Notifications

The host tells the phone when a session finishes a run (`done`), waits for you (`input`), or when the agent asks to
notify you (`notify_phone`). With Portal closed, it sends a push notification through Portal's push relay
(`https://genericjam.com/portal/push`).

Agents get a `notify_phone` tool once this computer is paired and a phone registered for pushes (open Portal on the
phone once). Ask the agent to "ping me on my phone when you're done". If the host isn't running, the tool tells the agent
the note won't go out, instead of losing it.

`PORTAL_PUSH_RELAY=off` turns pushes off (the phone still hears about everything while Portal is open).
`PORTAL_PUSH_RELAY=<url>` uses another push relay.

## Privacy

- **The relay** (`wss://my.omp.sh`, or yours) only passes sealed frames between the host and the phones: everything is
  encrypted end to end (AES-256-GCM) with the room key, which only this computer and your paired phones hold. The relay
  sees room ids, frame sizes and timing.
- **The push relay** sees, in transit, the notification it delivers (the session's title and a short text such as
  "finished" or the agent's note, the computer's name) and the phone's push token. It keeps neither.
- **The pairing code is a secret.** Whoever holds it can open every shared session on this computer, with its tools. It
  lives in `~/.config/portal/mac_host.json`, readable by you only. If it leaks, run `/portal pair --new`.
- The host's log never holds the pairing code, room keys, session links or push tokens.

## Update

```sh
omp plugin upgrade omp-portal
```

Then restart omp and run `/portal host install` to restart the host on the new code. Sessions the phone started in the
background end with the old host; resume them from the phone.

## Uninstall

```
/portal host uninstall --restore-autostart
```

```sh
omp plugin uninstall omp-portal
rm -rf ~/.config/portal   # forget the pairing too (phones then show this computer as offline)
```

## For agents

Setting Portal up for the user:

1. `omp plugin install github:GenericJam/omp-portal`, then restart omp (or ask the user to).
2. Ask the user to run `/portal pair` in omp's terminal UI and scan the QR in Portal on their phone. Never ask for,
   print or log the pairing code (`--text`); it gives full control of this computer's sessions.
3. Run `/portal host install` (or ask the user to), then `/portal status` to confirm: paired, host running,
   `collab.autoStart: control`.
4. Tell the user that sessions already running share themselves after a restart (or `/collab`).

Use `notify_phone` only when the user asked to be notified, when a long task finished and they may be away, or when
you need their answer. One or two plain sentences.

## Environment

| Variable                  | Default                                  | Meaning                                                    |
| ------------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| `PORTAL_HOST_CONFIG`      | `~/.config/portal/mac_host.json`         | The pairing (push tokens and state files live beside it). |
| `PORTAL_RELAY`            | `wss://my.omp.sh`                        | The relay for the next pairing.                            |
| `PORTAL_RELAY_FALLBACK`   | none                                     | Fallback relays for the next pairing (comma-separated).    |
| `PORTAL_PUSH_RELAY`       | `https://genericjam.com/portal/push`     | The push relay, or `off`.                                  |
| `PORTAL_NOTIFY_DIR`       | `~/.config/portal/notify`                | Where `notify_phone` leaves notes for the host.            |
| `PORTAL_OMP` / `PORTAL_REX` | `omp` / `rex` on the PATH              | The omp and rex the host runs.                             |
| `PORTAL_OMP_SESSIONS`     | `~/.omp/agent/sessions`                  | Where omp saves sessions.                                  |
| `PI_CODING_AGENT_DIR`     | `~/.omp/agent`                           | omp's agent directory (its `sessions/`), when you moved it. |
| `SHELL`                   | your login shell                         | Whose environment headless sessions get.                   |
| `PORTAL_PUSH_DIR`         | `~/.config/portal/push`                  | The Elixir host's FCM/APNs credentials; this host only notes they exist. |

`/portal host install` records the ones that are set, with your PATH, in the login service. Install again after
changing them.

The host trusts the operating system's certificate store as well as Bun's bundled one, so it works behind TLS
inspection (Cloudflare WARP and the like).

## Coming from Portal's Elixir host

The plugin reads the same `~/.config/portal/mac_host.json`, `push_tokens.json` and `notify/` spool: phones paired with
`mix portal.pair` keep working. Stop the Elixir host first (`mix portal.host --uninstall` if it runs at login): only
one host may serve a pairing. While an Elixir host serves it, the plugin's host refuses to start (it exits, logging
why; the login service tries again every 30 s, so it takes over once the Elixir host stops).

What only the Elixir host does: push with this computer's own FCM/APNs credentials (`~/.config/portal/push/`). The
plugin always pushes through the push relay.

## Development

```sh
BUN_BE_BUN=1 omp install
BUN_BE_BUN=1 omp test             # or: bun test
BUN_BE_BUN=1 omp x tsc --noEmit
test/interop/run.sh               # Portal's Elixir phone client against this host (needs Elixir, a portal checkout and portal-relay)
```

See [AGENTS.md](AGENTS.md).

## License

MIT. `words/bip39_english.txt` is the BIP39 English word list
([bitcoin/bips](https://github.com/bitcoin/bips/blob/master/bip-0039/english.txt)), which spells the check words.
