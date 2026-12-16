# Working in this repository

OMP loads two installations of this plugin on this machine. Keep them apart.

| Environment | Command | Plugin source | Purpose |
|---|---|---|---|
| Default profile | `omp ...` | npm package `omp-mistral-vibe@<published>` | What a user gets. Test released behaviour here. |
| Dev profile | `omp --profile omp-dev ...` | symlink to this checkout (`omp plugin link .`) | Test the working tree, including uncommitted edits. |

Facts that took a wrong turn once and must not be re-learned by trial:

- Plugin registration is **per profile**. The default profile's plugins live in
  `~/.omp/plugins`; a named profile's live in
  `~/.omp/profiles/<name>/plugins`. `plugin install`/`link` without `--profile`
  changes the **default** profile.
- The dev profile's `node_modules/omp-mistral-vibe` is a symlink, so edits in
  this checkout apply immediately. Reinstall only after changing `package.json`.
- `PI_CONFIG_DIR` moves the whole config root (default `.omp`). It is the way to
  get a fully separate environment, credentials included.
- Credentials are per profile. The seat OIDC row lives in whichever profile
  signed in. Never copy a row between profiles: a refresh grant is single-use,
  and two rows exchanging the same grant trip reuse detection and kill it.
  Sign in again instead: `/login mistral-vibe` → browser OIDC.

## Sign-in

The menu has two rows, as Vibe 3.2.4 does: the Mistral account (browser OIDC) and
an API key. After the browser returns, the terminal names the approved account and
asks which organization and workspace to bill; nothing is stored until that answer
arrives. Headless hosts select the device grant with `MISTRAL_VIBE_METHOD=device_code`.

## Verify what is loaded

```sh
# Default profile must be the published package (no dev-only symbols):
grep -c forgetCredentialBindings ~/.omp/plugins/node_modules/omp-mistral-vibe/extensions/lib/plan.ts || true

# Dev profile must point at this checkout:
readlink ~/.omp/profiles/omp-dev/plugins/node_modules/omp-mistral-vibe
```

## Gates before reporting a change

```sh
bun test                                   # full suite
npm run -s test:proxy                      # forward proxy suite
npm run -s check:pack                      # packed contents
OMP_BIN=$HOME/scoop/apps/oh-my-pi/current/omp.exe node scripts/omp-plugin-smoke.mjs
```

A real seat turn, in the profile that owns the seat row:

```sh
omp models --json | jq -r '.models[] | select(.provider=="mistral-vibe") | .id'
omp -p "Reply with the single word: ok" --model mistral-vibe/<id> --mode json
```

Expect `stopReason: "stop"` and a `usage` block with a non-zero `cost`. The
seat's `vibe_budget` moves; the API allowance does not. Without tenant headers
the API answers `401`, so a turn that fails with `401` means tenant resolution
broke, not that the token is invalid.

## Before a change lands

- Treat `extensions/lib/plan.ts` (login, refresh, tenant), `browser-oidc.ts`,
  `cache-store.ts` and `proxy/` as sensitive paths: a wrong change can strand a
  credential or spend a rotating grant twice. Every change there starts from a
  failing test.
- Keep the suites hermetic: no network, no real key, no user profile. A live
  Mistral run belongs to the smoke and spends real quota; run it only when asked.
- Never commit a credential, a token, or a fixture copied from a real session.
  `npm run check:pack` scans the tarball for key and token shapes.
- Provider stream hooks do not survive `-e <file>`: the explicit-extension
  path mirrors provider registrations as data, so `stream` never runs and
  requests lose the per-credential tenant headers. Verify stream behaviour from
  an installed or linked plugin.
- Open OAuth URLs with `Start-Process -FilePath '<url>'`, never
  `cmd /c start "" <url>`: cmd splits the URL at `&`, and the provider then
  reports `invalid_client` for a request that never carried the `client_id`.
- The extension loads once per process. After editing, restart OMP; a linked
  profile picks the file up only at start. `/reload-plugins` reloads skills,
  commands, agents and MCP, not extension hooks or tools, and says so.
