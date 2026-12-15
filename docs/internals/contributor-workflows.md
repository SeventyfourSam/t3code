# Contributor Workflows (Code Map, Dev Servers, Evals, PRs, Docs)

Moved out of `AGENTS.md` to avoid injecting low-frequency maps and workflow prose on every coding turn. Read when navigating areas, running dev servers, editing model-facing text, writing docs, or opening PRs.

## Where code lives

- `apps/server` — WebSocket, Effect services, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing.
- `apps/web` / `apps/desktop` / `apps/mobile` / `apps/marketing` — React/Vite UI, Electron wrapper, React Native app, site.
- `packages/contracts` — Effect/Schema wire contracts + small derived helpers.
- `packages/shared` — Shared runtime utils (subpath exports, no barrel).
- `packages/client-runtime` — Shared web/mobile connection & domain state.
- `.repos/` — Vendored read-only references (never edit/import).

## Internal docs by area (read before editing that area)

- Custom fork features, `custom/` isolation rules, invariants & upstream sync: [custom-fork.md](custom-fork.md)
- Architecture & glossary: [00_glossary.md](00_glossary.md), [01_architecture.md](01_architecture.md)
- Server Effect services & errors: [02_effect-services.md](02_effect-services.md) (and `.repos/effect/LLMS.md`)
- Providers & ACP: [03_providers.md](03_providers.md)
- Auth, MCP, guest links, security: [04_environment-auth.md](04_environment-auth.md), [SECURITY.md](../../SECURITY.md)
- Remote / peer links / T3 Connect: [05_remote.md](05_remote.md), [06_t3-connect.md](06_t3-connect.md)
- Updates & analytics: [07_server-updates.md](07_server-updates.md), [08_product-analytics.md](08_product-analytics.md)
- Client runtime / Web UI / Mobile: [09_connection-runtime.md](09_connection-runtime.md), [10_web-ui.md](10_web-ui.md), [11_mobile-layout.md](11_mobile-layout.md), [12_mobile-navigation.md](12_mobile-navigation.md), [13_mobile-development.md](13_mobile-development.md)
- i18n / Testing / Perf / Scripts: [14_i18n.md](14_i18n.md), [15_testing.md](15_testing.md), [16_performance-regressions.md](16_performance-regressions.md), [17_scripts.md](17_scripts.md)

## Verification tips

- Iterate with targeted `vp test run <files>` and `vp run typecheck`; run `node -e` from the owning package.
- Before pushing, run `vp run check:changed`. Do not run repo-wide checks (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked.
- Follow [15_testing.md](15_testing.md) (no real-time sleeps/polling in tests).

## Dev servers and test data

See [00_development.md](../operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and reusable dev auth.

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Evals

`evals/` checks how real models behave with T3 Code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](../../evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill.
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](../../CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions, cross-component constraints, and hard-to-discover traps. Skip anything reading the source already answers; never maintain field/method/constant catalogs or append PR summaries.
- Rewrite or remove affected text when behavior changes instead of appending.
- `docs/user/` is end-user task guidance without implementation details; `docs/operations/` is maintainer runbooks.
- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
