# T3 Code

Multi-surface GUI (web, desktop, mobile) over a Node WebSocket server (`t3`) wrapping coding-agent CLIs. Code map, internal doc index, dev servers, PRs, evals & docs workflows: [contributor-workflows.md](docs/internals/contributor-workflows.md) ([project-overview.md](docs/internals/project-overview.md)). Custom fork architecture, feature map, invariants & upstream-sync guide: [custom-fork.md](docs/internals/custom-fork.md).

## Safety

1. **Never kill by pattern:** No `pkill -f`, `pgrep | kill`, or path-matching kills (your own agent shares this path). Kill only a captured PID or verified port owner.
2. **Never write to live `~/.t3/userdata`:** Reading/copying is fine; never start a server against it, open it read-write, or clean it up.
3. **Never bake in origins:** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev (Vite proxies `/api`, `/ws`, `/oauth`, `/.well-known`).
4. **Never edit/import `.repos/`** (vendored read-only references).

## Core rules

- Read relevant `docs/internals/` docs before editing an area (index in [contributor-workflows.md](docs/internals/contributor-workflows.md)).
- Keep complexity at adapter boundaries; orchestration stays pure, UI stays dumb (YAGNI).
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (raw RPC clients stay in `rpc/`).
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers.
- Frontend/contract changes must check all surfaces (see `.claude/rules/frontend-surfaces.md`).
- Prefer inferred types; avoid `any`. Default to no comments (1–4 lines only for non-obvious quirks; `t3code/no-low-value-comments`).
- Never make a PR unless explicitly asked. Do not commit plans or scratch files.

## Verification

- Iterate with targeted `vp test run <files>` and `vp run typecheck`; run `vp run check:changed` before pushing.
- **Never run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked. No real-time sleeps/polling in tests (`docs/internals/15_testing.md`).
