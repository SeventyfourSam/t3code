# T3 Code — Product Overview & Design Philosophy

Moved out of `AGENTS.md` so the always-injected rule file stays compact. Read when you need product context or design principles.

## What makes T3 Code special

T3 Code is an open-source, minimal GUI for coding agents (Codex, Claude Code, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx) — a "bring-your-own-subscription" alternative to Claude Desktop, Codex App, Cursor Glass, and Conductor.

1. **Open at the core:** We work in the open and share source code under MIT (trademarks/branding are separate; see [TRADEMARK.md](../../TRADEMARK.md)).
2. **Performance without compromise:** Regularly guard against websocket payload bloat, GPU-spiking CSS animations, and expensive list renders.
3. **Remote ready:** The `t3` WebSocket architecture supports LAN, Tailscale, and T3 Connect tunnels; new features must work across local, remote/relay, and tunnel modes.
4. **Multi-surface:** Three app surfaces — **web** (`app.t3.codes` + local `t3`), **desktop** (Electron bundling the server runner), and **mobile** (React Native iOS/Android).

## Design philosophy (from Theo)

- Favor ambitious ideas, simple systems, and software that feels obvious.
- Do not preserve complexity just because it exists, and do not introduce machinery just because it looks architecturally impressive.
- Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.
- Channel "measure twice, cut once" and YAGNI. Fight scope creep; honor the developer's intent minimally and realistically.
- Treat repo instructions as good defaults that the developer's preferences can override.

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = Theo, Julius, and the people building T3 Code. **user** = person driving coding agents in T3 Code. **agent** = coding agent running inside T3 Code.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](00_glossary.md).
