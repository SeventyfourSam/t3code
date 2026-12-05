# T3 Code

Minimal multi-surface GUI (web, desktop, mobile) over a Node WebSocket server (`t3`) wrapping coding-agent CLIs. Product philosophy & terminology: [project-overview.md](docs/internals/project-overview.md). Dev servers, PRs, evals & docs workflows: [contributor-workflows.md](docs/internals/contributor-workflows.md).

## Safety — three ways to hurt yourself

1. **Never kill by pattern:** No `pkill -f`, `pgrep | kill`, or path-matching kills (your own agent process shares this path). Kill only a captured PID or verified port owner.
2. **Never write to live `~/.t3/userdata`:** Reading/copying is fine; never start a server against it, open it read-write, or clean it up.
3. **Never bake in origins:** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev (Vite proxies `/api`, `/ws`, `/oauth`, `/.well-known`).

## Where code lives

- `apps/server` — WebSocket, Effect services, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing.
- `apps/web` / `apps/desktop` / `apps/mobile` / `apps/marketing` — React/Vite UI, Electron wrapper, React Native app, site.
- `packages/contracts` — Effect/Schema wire contracts + small derived helpers.
- `packages/shared` — Shared runtime utils (subpath exports, no barrel).
- `packages/client-runtime` — Shared web/mobile connection & domain state.
- `.repos/` — Vendored read-only references (never edit/import).

## Internal docs by area (read before editing that area)

- Architecture & glossary: [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)
- Server Effect services & errors: [02_effect-services.md](docs/internals/02_effect-services.md) (and `.repos/effect/LLMS.md`)
- Providers & ACP: [03_providers.md](docs/internals/03_providers.md)
- Auth, MCP, guest links, security: [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)
- Remote / peer links / T3 Connect: [05_remote.md](docs/internals/05_remote.md), [06_t3-connect.md](docs/internals/06_t3-connect.md)
- Updates & analytics: [07_server-updates.md](docs/internals/07_server-updates.md), [08_product-analytics.md](docs/internals/08_product-analytics.md)
- Client runtime / Web UI / Mobile: [09_connection-runtime.md](docs/internals/09_connection-runtime.md), [10_web-ui.md](docs/internals/10_web-ui.md), [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md)
- i18n / Testing / Perf / Scripts: [14_i18n.md](docs/internals/14_i18n.md), [15_testing.md](docs/internals/15_testing.md), [16_performance-regressions.md](docs/internals/16_performance-regressions.md), [17_scripts.md](docs/internals/17_scripts.md)

## Core rules & taste

- Keep complexity at adapter boundaries; orchestration stays pure, UI stays dumb; fight scope creep (YAGNI).
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (raw RPC clients stay in `rpc/`).
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers.
- Frontend/contract changes must check all surfaces (web/desktop/mobile/providers/contracts/i18n/reverse states); see `.claude/rules/frontend-surfaces.md`.
- Prefer inferred types; avoid `any`. Default to no comments (1–4 lines only for non-obvious constraints/quirks; `t3code/no-low-value-comments`).
- Never make a PR unless explicitly asked. Do not commit plans or scratch files.

## Verification

- Iterate with targeted `vp test run <files>` and `vp run typecheck`; run `node -e` from the owning package.
- Before pushing, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked.
- Follow [15_testing.md](docs/internals/15_testing.md) (no real-time sleeps/polling in tests).
