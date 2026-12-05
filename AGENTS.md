# portal-host: notes for agents

The computer side of [Portal](https://github.com/GenericJam/portal), one package for three agents:

- an omp plugin (`package.json#omp.extensions`: `src/extension.ts`): `/portal`, `notify_phone`, keeping omp's
  `collab.autoStart` on; omp's own Collab shares omp sessions;
- a pi package (`package.json#pi.extensions`: `src/pi/extension.ts`): `/portal`, `notify_phone`, and the sharing pi
  lacks: `src/pi/collab.ts` hosts each pi session as an omp Collab room (protocol 3, `@oh-my-pi/pi-wire`) on
  `wss://relay.genericjam.com`, `src/pi/translate.ts` makes pi's entries and events omp's, `src/pi/ui.ts` races pi's
  dialogs against the phones, `src/pi/registry.ts` publishes live pi sessions to the host (owner-only directory, Unix
  socket; links never on disk);
- an opencode plugin (OpenCode 2; `package.json#exports`: `.` is `src/opencode/plugin.ts`, the server part with
  `notify_phone`; `./tui` is `src/opencode/tui.tsx`, the terminal part with `/portal` and the QR in a dialog, Solid JSX
  that opencode compiles: `tsconfig.json` has `jsx: preserve`, `src/opencode/plugin-api.ts` declares the API and the
  elements). opencode's sessions need nothing inside opencode: OpenCode 2's one background server per user runs them
  all, and the directory host bridges its HTTP API and event stream (`src/opencode/api.ts`), hosting each session's
  room itself (`src/opencode/bridge.ts`, with `CollabHost`; `src/opencode/translate.ts` makes opencode's messages,
  events, permission requests and forms omp's). The server's password stays in memory;
- the directory host (`src/daemon.ts`, `src/host.ts`), one for all three: `src/agents.ts` lists each installed agent's
  sessions (omp through its CLI, pi through the registry, opencode through the bridge, whose saved sessions come from
  its server: `Agent.saved`), `src/runner.ts` starts any of them (Rex, or headless in a pseudo-terminal: `src/pty.ts`;
  opencode's in its server: `Launch.open`).

omp loads only `omp.extensions` when both manifests exist; pi only reads `pi`. The host is a port of the Elixir host in
the portal repo (`lib/mix/portal/*.ex`, `lib/portal/collab/{directory,link,wire,socket}.ex`); each module's doc names its
Elixir counterpart.

## Runtime-neutral

Everything in `src/` runs under omp's Bun (`BUN_BE_BUN=1 omp src/daemon.ts`) and under Node 22.19 or later
(`node src/daemon.ts`; pi runs its extension on Node): `node:` modules, the global `WebSocket`, `import.meta.dirname`,
no `Bun.*` (the one exception, Bun's terminal in `src/pty.ts`, is looked up at run time). `tsconfig.node.json` checks
`src/` against Node's types only, and `tsconfig.json` allows only erasable TypeScript (`verbatimModuleSyntax`,
`erasableSyntaxOnly`), which Node runs without a build. Tests run under Bun.

## Wire compatibility comes first

Phones in the field talk to this host. Never change, without the same change in the portal repo and a new phone
release: the pairing code (`portal://mac?l=&n=&p=&f=`), check words, sealing, the signed listing body and its
fields (`agent` on sessions, stopped and new ones, `agents`), the phone's frames (`list`, `resume`, `new` with its
`agent`, `push`), notices, the push relay request, the files `mac_host.json`, `push_tokens.json` and the `notify/`
spool, and the Collab frames a pi session sends (Portal's guest reads them as omp's).

The shared test vectors prove it:

- `test/fixtures/vectors.json` is made by the Elixir code (portal repo:
  `MIX_ENV=test mix run test/fixtures/omp_plugin/generate.exs`). Copy it here unchanged; `test/vectors.test.ts`
  checks this code against it. Never edit it by hand or let a formatter touch it (`.prettierignore`).
- `test/fixtures/ts_vectors.json` is made here (`BUN_BE_BUN=1 omp scripts/gen-ts-vectors.ts`) and copied to the
  portal repo's `test/fixtures/omp_plugin/`, where `Portal.OmpPluginVectorsTest` checks that the phone and the
  Elixir host read it.
- `test/interop/run.sh [portal checkout] [portal-relay checkout]` runs Portal's own phone client
  (`Portal.Collab.MacDirectory`) against this host (under omp's Bun) and a stand-in omp through a local portal-relay.
- `test/interop/run-pi.sh [portal checkout] [portal-relay checkout]` installs pi from npm into a temporary prefix, with
  a stand-in model (`test/interop/pi-fake.ts`, pi's faux provider: no API key), runs the host under Node, and has
  Portal's clients resume a saved pi session, join it (`Portal.Collab.Session`), prompt, run slash commands (one queued behind a run is dropped when it's aborted), abort and answer a confirm,
  then start a new pi session.

- `test/interop/run-opencode.sh [portal checkout] [portal-relay checkout]` installs OpenCode 2 from npm into a
  temporary prefix, runs an isolated `opencode serve` (its own password, database and XDG directories) with a stand-in
  model (`test/interop/opencode-fake.ts`), the host under Node, and has Portal's clients resume a saved opencode session,
  join it, run a slash command, stream, steer, abort, answer a permission and a question, see a question answered through the API
  withdrawn, then start a new one. `test/fixtures/opencode/` holds messages and events recorded from a real run.

All need Elixir and both checkouts (portal-relay is private), so they are local checks, not CI: run them after any
change to the host, the pi extension or the protocol.

## Checks

```sh
BUN_BE_BUN=1 omp install
BUN_BE_BUN=1 omp test
BUN_BE_BUN=1 omp x tsc --noEmit
BUN_BE_BUN=1 omp x tsc --noEmit -p tsconfig.node.json
BUN_BE_BUN=1 omp x prettier --check src test scripts
```

CI (`.github/workflows/ci.yml`) runs the same with Bun, and loads the code under Node 22.19. Tests run under a
throwaway `HOME` (`test/setup.ts`): never point a test at the real `~/.config/portal`, `~/.omp`, `~/.pi`, the push
relay or a public Collab relay.

## Rules

- Secrets: the pairing code, room keys, session links and push tokens never go to a log, the transcript, a session
  file, a registry file or a commit. The QR is shown in an overlay only; `--text` is the only way to print the code.
- The extensions run inside the user's agent: no work at load beyond reading a few small files, no timers before
  `session_start`.
- The agents' extension APIs are declared here (`src/omp-api.ts`, `src/pi/api.ts`, `src/opencode/plugin-api.ts`;
  the parts used): the package
  depends on neither agent's package. pi hands its extensions `typebox`, imported only inside pi.
- Users install with `omp plugin install github:GenericJam/portal-host`,
  `pi install git:github.com/GenericJam/portal-host` and `opencode plugin add github:GenericJam/portal-host#main`: keep
  the three manifests (`omp`, `pi`, `exports`), and keep runtime dependencies to a minimum
  (one today: `qrcode-generator`).
- The login service keeps the omp-only plugin's names (`com.genericjam.omp-portal`, `omp-portal-host.service`, the pid
  file), so an install replaces the old service instead of running a second host.
