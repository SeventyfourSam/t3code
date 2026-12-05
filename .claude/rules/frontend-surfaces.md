---
paths:
  - "apps/web/**"
  - "apps/mobile/**"
  - "apps/desktop/**"
  - "packages/client-runtime/**"
  - "packages/contracts/**"
---

# Multi-Surface & Frontend Checklist

Before calling frontend or wire-contract work done, check which entries apply:

- **Entry points:** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients:** Web (`app.t3.codes` + local `t3`), desktop (Electron shell/IPC), and mobile (React Native). Shared logic lives in `packages/client-runtime`.
- **Providers:** Every provider adapter needs a decision, even if "not supported here".
- **Agents:** User-triggered capabilities should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts:** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states:** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen).
- **Connection modes:** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages:** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See `docs/internals/14_i18n.md`.
- **Web UI rules:** `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle`); React effects only sync with external systems (`// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`); no continuously repainting animations. See `docs/internals/10_web-ui.md`.
- **Integrated verification:** Give user-visible frontend changes one real-client pass (`test-t3-app` for web, `test-t3-mobile` for mobile; primary agent only, use `Replay (dev)` unless a real provider is needed).
