# omp-portal: notes for agents

The computer side of [Portal](https://github.com/GenericJam/portal) as an omp plugin: `src/extension.ts` (the
`/portal` command, `notify_phone`, keeping `collab.autoStart` on) and `src/daemon.ts` (the host, run with omp's
embedded Bun: `BUN_BE_BUN=1 omp src/daemon.ts`). It is a port of the Elixir host in the portal repo
(`lib/mix/portal/*.ex`, `lib/portal/collab/{directory,link,wire,socket}.ex`); each module's doc names its Elixir
counterpart.

## Wire compatibility comes first

Phones in the field talk to this host. Never change, without the same change in the portal repo and a new phone
release: the pairing code (`portal://mac?l=&n=&p=&f=`), check words, sealing, the signed listing body and its
fields, the phone's frames (`list`, `resume`, `new`, `push`), notices, the push relay request, and the files
`mac_host.json`, `push_tokens.json` and the `notify/` spool.

The shared test vectors prove it:

- `test/fixtures/vectors.json` is made by the Elixir code (portal repo:
  `MIX_ENV=test mix run test/fixtures/omp_plugin/generate.exs`). Copy it here unchanged; `test/vectors.test.ts`
  checks this code against it. Never edit it by hand or let a formatter touch it (`.prettierignore`).
- `test/fixtures/ts_vectors.json` is made here (`BUN_BE_BUN=1 omp scripts/gen-ts-vectors.ts`) and copied to the
  portal repo's `test/fixtures/omp_plugin/`, where `Portal.OmpPluginVectorsTest` checks that the phone and the
  Elixir host read it.
- `test/interop/run.sh [portal checkout] [portal-relay checkout]` runs Portal's own phone client
  (`Portal.Collab.MacDirectory`) against this host through a local portal-relay. It needs Elixir and both checkouts
  (portal-relay is private), so it is a local check, not CI: run it after any change to the host or the protocol.

## Checks

```sh
BUN_BE_BUN=1 omp install
BUN_BE_BUN=1 omp test
BUN_BE_BUN=1 omp x tsc --noEmit
BUN_BE_BUN=1 omp x prettier --check src test scripts
```

CI (`.github/workflows/ci.yml`) runs the same with Bun. Tests run under a throwaway `HOME` (`test/setup.ts`): never
point a test at the real `~/.config/portal`, `~/.omp` or the push relay.

## Rules

- Secrets: the pairing code, room keys, session links and push tokens never go to a log, the transcript, a session
  file or a commit. The QR is shown in an overlay only; `--text` is the only way to print the code.
- The extension runs inside the user's omp: no work at load beyond reading two small files, no raw timers.
- omp's extension API is declared in `src/omp-api.ts` (the parts used): the plugin doesn't depend on omp's package.
- Users install with `omp plugin install github:GenericJam/omp-portal`: keep `package.json#omp.extensions`, and keep
  runtime dependencies to a minimum (one today: `qrcode-generator`).
- Shipping a change to users: bump `version` in `package.json` with it. `omp plugin upgrade omp-portal` compares
  versions, so a new commit under the same version reaches nobody ("up to date").
