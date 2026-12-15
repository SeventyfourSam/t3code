# Custom Fork Architecture & Agent Handoff Guide

This repository (`branch: custom`, `origin: SeventyfourSam/t3code`) is a maintained custom fork of `upstream/main` (`pingdotgg/t3code`). Read this guide before modifying any custom feature, adding tests, or syncing with `upstream/main`.

## 1. Fork Isolation Conventions

Every custom feature follows three strict boundaries so future merges from `upstream/main` stay mechanical:

1. **Custom code lives in isolated directories**:
   - Dedicated top-level server feature dirs (zero upstream files): `apps/server/src/auxModel/`, `apps/server/src/notifications/`, `apps/server/src/traffic/`, `apps/server/src/translation/`, `apps/server/src/mcp/toolkits/vision/`.
   - Local `custom/` subdirectories next to the upstream module they extend across `packages/`, `apps/server/`, `apps/web/`, `apps/mobile/`, `apps/desktop/`, and `scripts/`.
   - Modified upstream files should contain minimal 1-to-few-line hooks delegating into those custom modules; never duplicate whole upstream files or re-indent upstream blocks when an early-return/wrapper hook works.
2. **Custom tests live in `custom/` (or dedicated feature dirs)**, never inside upstream test files:
   - `apps/web` and `packages/**` have **0 modified upstream test files**.
   - `apps/server` keeps only **12 unavoidable minimal edits** (+27/-6 lines total) in upstream tests where fork behavior intentionally differs from upstream (see Section 4).
3. **Comment & lint discipline**:
   - `t3code/no-low-value-comments` enforces `MAX_COMMENT_LINES = 4` per comment block, no dividers, no JSDoc type tags, no bare `#123` refs, and no identifier-restating comments. Put architectural overview here; keep inline comments to 1-4 lines stating non-obvious invariants.
   - `apps/web` and `apps/mobile` enforce **0 React Compiler bailouts** (`reactCompilerCoverage.test.ts`). Avoid `try/finally` inside hooks/handlers and manual memo patterns that trigger bailouts.
   - Fork i18n keys are maintained in `en.json` and `zh.json` only (upstream key ordering preserved; other locales are untouched).

---

## 2. Custom Subsystems Map

### 2.1 Context Policy, Aux Model Router & Vision (`peek_image`)

Central hot-reloading JSON config (`<stateDir>/context-policy.json`, mtime-cached) plus multi-model fallback HTTP client with SSE stall detection and 429 retry, powering context evaluation, rollover summaries, Bark summaries, traffic diagnosis, translation fallback, and the `peek_image` MCP vision tool.

- **Server**:
  - `apps/server/src/auxModel/ContextPolicy.ts` - Loads/merges `context-policy.json` (`auxModel`, `context`, `rollover`, `notifications.bark`, `traffic` sections) with safe defaults and clamping.
  - `apps/server/src/auxModel/AuxModelRouter.ts` - Profiles (`decision`, `vision`, `translation`), model failover, SSE streaming idle/first-text/total timeouts, indefinite HTTP 429 retry with backoff, `extractJsonObject`.
  - `apps/server/src/auxModel/PeekImageService.ts` - Reads local PNG/JPEG/WebP/GIF files (size-capped), encodes base64 image blocks, dispatches to the `vision` profile.
  - `apps/server/src/mcp/toolkits/vision/{tools,handlers}.ts` & `apps/server/src/mcp/custom/McpHttpServerCustom.ts` - Registers `peek_image` MCP tool (always-loaded in `agentContextBudget.json` and allowed in Claude read-only/Plan mode via `CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS`) and gates `preview_*` / `device_*` tools behind session capabilities.
- **Client**: `packages/client-runtime/src/custom/t3ToolSummaryCustom.ts` summarizes `peek_image` calls in work logs.
- **Tests**: `apps/server/src/auxModel/AuxModelRouter.test.ts` (covers router, policy, and `PeekImageService`), `apps/server/src/mcp/custom/McpHttpServer.test.ts`.

### 2.2 Context Guardian, Auto-Rollover, Retention & Session Details

Monitors per-thread context usage (tokens, active images/bytes, cache hit rate, stream output speed, compaction count), advises or triggers compaction/rollover into a fresh provider core ("context rollover"), prunes retired cores and cold work items outside the hot rollback zone, and surfaces deep breakdowns + controls in the UI.

- **Contracts**: `packages/contracts/src/custom/orchestrationV2Custom.ts` (compact `schemaDsl.ts` definitions for `rolloverKind`, `contextTelemetry`, `contextAdvice`, `ThreadSessionMetrics`, `ThreadContextDetails`, `SetThreadPendingRollover`), wired into `packages/contracts/src/orchestrationV2.ts` and `providerRuntime.ts`.
- **Server (`apps/server/src/orchestration-v2/`)**:
  - `ContextGuardianService.ts` - Listens to `run.updated`, computes token/image/cache/speed metrics, runs idle/threshold evaluation via `AuxModelRouter`, publishes context telemetry/advice, and dispatches auto-compaction when enabled.
  - `ContextRolloverService.ts` - Intercepts runs when `pendingRollover` or `afterCompactions` triggers, requests/builds a rollover handoff summary, launches an `anchor` run on a fresh provider core (`freshContext: true`), and falls back cleanly on dispatch failure.
  - `ThreadContextDetailsQuery.ts` - Single-pass inspector combining transcript JSONL breakdown (Claude/Codex/Antigravity segments), active image attachment tracking, and disk file health audit (`orchestration.getThreadContextDetails`).
  - `ThreadRetentionService.ts` - Plans and executes retention pruning of retired provider cores beyond `maxRetainedRetiredCores` and cold work items outside `hotRollbackFormalTurns` (preserving plan items when `keepPlanItems: true`); emits `streamPrunedItems` consumed by `ThreadTranslation`.
  - `ThreadSessionMetricsQuery.ts` - Aggregates per-core metrics, rollback zone boundaries, and storage sizes (`orchestration.getThreadSessionMetrics`).
  - `NativeCoreStorage.ts` & `NativeHistoryDeletion.ts` - Computes disk footprint for native session files and performs verified deletion of retired/deleted native sessions across drivers.
  - `custom/{orchestrationHooks,orchestratorCustom,planNativeThreadDeletion,runtimeLayerCustom,UsageLimitRecoveryWorkerCustom}.ts` - Acyclic hook helpers called by `Orchestrator.ts`, `CheckpointRollbackService.ts`, `ProjectionStore.ts`, `ProviderSessionManager.ts`, `ProviderSwitchService.ts`, `ProviderTurnStartService.ts`, `EffectOutbox.ts`, `EffectWorker.ts`, `WireProjection.ts`, `http.ts`, and `runtimeLayer.ts`.
- **Client Runtime**: `packages/client-runtime/src/state/composerMetrics.ts` (unified context/quota/speed/cache metric pills, thresholds, hub quota pools, and tone tiers) & `packages/client-runtime/src/state/custom/stateCustom.ts`.
- **Web & Mobile**:
  - `apps/web/src/components/chat/custom/ComposerMetrics.tsx` & `apps/mobile/src/features/threads/custom/ComposerMetrics.tsx` - Compact composer status row & popover/sheet. **Trap**: On mobile web viewports (`< 640px`), the resting wrapper in `ChatComposer.tsx` MUST keep `data-chat-composer-resting-controls="true"` or focusing the form unmounts the row before `click` fires.
  - `apps/web/src/components/chat/custom/SessionDetailsPanel.tsx` & `ThreadDetailsSession.tsx` - Right-panel "Session" tab with context breakdown bars, core cards, retention/audit lists, and rollover/re-analyze triggers.
  - `apps/web/src/components/chat/custom/rolloverTimeline.ts` - Renders rollover dividers and determines hot rollback target availability (`MessagesTimeline.logic.ts`, `ChatView.logic.ts`).
- **Tests**: `apps/server/src/orchestration-v2/custom/contextAndRetention.test.ts`, `runtimeAndAdapters.test.ts`; `packages/client-runtime/src/state/custom/stateCustom.test.ts`; `apps/web/src/components/chat/custom/{RolloverRevert,MessagesTimeline.logic}.test.ts`, `ComposerMetrics.browser.test.tsx`, `apps/web/src/components/custom/ChatView.browser.test.tsx`.

### 2.3 Thread & File Translation

Transparent bidirectional translation for Claude-backed threads (user prompts, runtime-request Q&A answers/feedback, assistant replies, reasoning, plans, HTML renders, and workspace file/SVG/HTML previews), backed by a dedicated SQLite queue with rolling conversation memory checkpoints and guest-message verification.

- **Contracts**: `packages/contracts/src/threadTranslation.ts` (`ThreadTranslationConfig` in `ServerSettings.translation`, `threadTranslation.observe` streaming RPC, `threadTranslation.control` command RPC, structured payload parsers).
- **Server (`apps/server/src/translation/`)**:
  - `TranslationStore.ts` - Owns `<stateDir>/translations.sqlite3` (`translation_threads`, `translation_jobs`); recovers interrupted `working`/`retrying`/`dispatching` rows on startup.
  - `ThreadTranslation.ts` - Coordinates outbound interception (blocks Claude user dispatches until translated or cancelled, with per-thread enable/disable), inbound assistant/item/file translation queue, rolling `memory` summaries every 24 items, HTML render attachment generation, and cleanup when `ThreadRetentionService` prunes items.
  - `translate.ts` - Prompt builder, Markdown/code-fence protection, HTML & SVG text-span extractor/replacer, SSE streaming client with stall detection (falls back to `context-policy.json` `translation` profile when no explicit endpoint is set).
  - `remoteView.ts` & `guest.ts` - Guest-thread translation view projection and HMAC/verified original-text propagation.
- **Web & Mobile**:
  - `apps/web/src/components/chat/custom/ThreadTranslation.tsx` & `apps/web/src/components/files/custom/FilePreviewTranslation.tsx` - Translation hooks/toggles wired into `ChatView`, `TimelineAssistantRows`, `TimelineUserMessageRow`, `TimelineWorkEntryRow`, `ComposerPendingUserInputPanel`, `HtmlRenderFrame`, and `FilePreviewPanel`.
  - `apps/mobile/src/features/threads/custom/ThreadTranslation.tsx` - Wired into `ThreadDetailScreen`, `ThreadFeed`, `thread-work-log`, `PendingUserInputCard`, and `ThreadSettingsSheet`.
- **Tests**: `apps/server/src/translation/translation.test.ts`; `apps/web/src/components/chat/custom/ThreadTranslation.test.ts`, `apps/web/src/components/custom/ChatView.browser.test.tsx`.

### 2.4 Custom Directory-Grouped Sidebars (Web & Mobile)

Replaces flat/status-grouped thread lists with a hierarchical `Environment -> Project Folder -> Threads / Drafts / Older Settled` tree while reusing upstream sidebar infrastructure.

- **Shared logic**: `packages/client-runtime/src/state/sidebarHierarchy.ts` + `packages/client-runtime/src/custom/providerTextColor.ts` + `apps/web/src/custom/theme.css` (`--thread-provider-color` CSS variables).
- **Web**: `apps/web/src/components/sidebar/custom/CustomSidebar.tsx` exports `useCustomSidebarTree` + `CustomSidebarTree`, plugged into upstream `apps/web/src/components/Sidebar.tsx` via `customTree?: boolean` (passed from `AppSidebarLayout.tsx`). All search, multi-select, menus, shortcuts, jump hints, and drag-to-composer come directly from upstream `Sidebar.tsx`.
- **Mobile**: `apps/mobile/src/features/threads/custom/CustomThreadNavigationSidebar.tsx` exports `useSidebar`, hooked into upstream `apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx`. All chrome, swipe actions, empty states, and `AnimatedLegendList` come directly from upstream.

### 2.5 Native Bound-Thread Sync & History Deletion

Keeps imported/bound native CLI threads (Claude, Codex, ACP/Antigravity, Pi, Cursor, OpenCode) synchronized with external terminal turns, rewinds native transcripts cleanly, and deletes underlying native session files when threads or retired cores are deleted.

- **Server**:
  - `apps/server/src/project/custom/NativeBoundThreadSync.ts` & `apps/server/src/project/NativeHistoryEvents.ts` & `apps/server/src/project/custom/projectCustom.ts` - Hooked from `AgentSessionImporter.ts`, `ProjectService.ts`, `orchestration-v2/http.ts`, and `wsCustom.ts`. Watches transcript/SQLite changes (`followBoundThread`), suppresses self-caused SQLite WAL write loops, applies pathless ACP cooldowns, and repairs partial imports.
  - `apps/server/src/provider/ClaudeSessionHistory.ts` & `apps/server/src/orchestration-v2/Adapters/custom/{claudeNativeHistory,codexNativeHistory,antigravityCustom}.ts` - Exact UTF-8 byte-offset Claude transcript rewind/deletion, Codex/Claude native history snapshot readers, stream output-rate tracking, and OS upstream-connection keepalive probes (prevents premature session release while an active upstream TCP socket is open).
  - `apps/server/src/orchestration-v2/custom/planNativeThreadDeletion.ts` & `NativeHistoryDeletion.ts` - Collects all native session refs across active/retired cores for deletion verification. **Invariant**: `Orchestrator.ts` intentionally loads full `attempts`/`providerThreads`/`providerTurns` during `planDeletion` so retired cores' native files are never orphaned.
  - Provider package hooks: `packages/provider-{core,acp,pi,cursor,opencode}/src/server/custom/*.ts` (`deleteStoredSession`, `deleteNativeHistory`, `historyFilesFor`, `hasActiveUpstreamConnection`, `readLiveTokenUsage`).
- **Tests**: `apps/server/src/project/custom/AgentSessionImporter.test.ts`, `apps/server/src/orchestration-v2/custom/runtimeAndAdapters.test.ts`, `apps/server/src/provider/custom/providerCustom.test.ts`.

### 2.6 Traffic Monitor & Idle Cold-Start Circuit Breaker

Polls Mihomo/Clash API (named pipe on Windows or Unix socket/HTTP URL) to track metered proxy usage, T3 active vs idle bytes, top hosts/processes, and unexpected idle provider cold starts; trips a per-thread circuit breaker and optionally runs Aux-model root-cause diagnosis + Bark alerts.

- **Contracts**: `packages/contracts/src/traffic.ts`, `packages/contracts/src/custom/rpcCustom.ts`.
- **Server (`apps/server/src/traffic/`)**:
  - `MihomoTrafficCollector.ts` - Connects to Mihomo `/connections` over named pipe/socket/HTTP and emits per-poll deltas classified by process, host, proxy (`meteredProxies`), T3 ownership, and idle state.
  - `TrafficStore.ts` - Owns `<stateDir>/traffic.sqlite3` (`traffic_minute_buckets`, `traffic_cold_starts`, `traffic_alerts`) with retention pruning.
  - `TrafficMonitorService.ts` & `TrafficMonitorHook.ts` - Background poller, budget/spike/idle-violation alerting, thread circuit breaker (`isTrafficThreadCircuitTripped`, `reportTrafficColdStart`), and RPC query/diagnose/ack/reset handlers.
- **Web**: `apps/web/src/routes/_chat.traffic.tsx` & `apps/web/src/components/traffic/TrafficPage.tsx` (nav link in `SidebarChrome.tsx`).
- **Tests**: `apps/server/src/traffic/TrafficMonitor.test.ts`.

### 2.7 Antigravity Quota, Step Usage & Usage Refresh Policy

Reads Antigravity OAuth quota directly (avoiding noisy subprocess probes), tracks per-step token usage from Antigravity ACP step telemetry, and suppresses automatic background usage polling in favor of startup-once + post-turn + manual refresh.

- **Server**:
  - `apps/server/src/provider/antigravityQuota.ts` & `custom/antigravityQuotaDriver.ts` - Direct OAuth token quota fetch, disposable ACP runtime token renewal (`quota_renew`), macOS keyring fallback.
  - `apps/server/src/provider/custom/antigravityStepUsage.ts` & `acp/custom/antigravityAcpCustom.ts` - Parses latest step usage from Antigravity session files, truncates oversized unranged file reads, deletes Antigravity session history.
  - `apps/server/src/usage/custom/UsageLimitSourcesCustom.ts` & `packages/provider-core/src/server/custom/providerCoreCustom.ts` - `ReadSubscriptionQuota` & `ClaimStartupQuota` Effect Context references: `managedProvider` probes quota once at startup (when claimed) and skips quota reads on idle periodic health checks unless `options.usage === true`. `usageLimitsRefresh.ts` on mobile short-circuits automatic refreshes.
  - `apps/server/src/scheduling/custom/DueHintWait.ts` & `apps/server/src/orchestration-v2/custom/UsageLimitRecoveryWorkerCustom.ts` - Custom scheduled wait/recovery hooks.
- **Tests**: `apps/server/src/provider/custom/providerCustom.test.ts`, `packages/provider-core/src/server/custom/providerCoreCustom.test.ts`.

### 2.8 Bark Push Notifications

Sends Bark push notifications for thread events (`completed`, `approval`, `userInput`, `failed`) with optional `AuxModelRouter` Chinese short summaries and settle debouncing.

- **Server**: `apps/server/src/notifications/BarkNotificationService.ts` (started in `apps/server/src/custom/serverCustom.ts`, configured under `notifications.bark` in `context-policy.json`).
- **Tests**: `apps/server/src/notifications/BarkNotificationService.test.ts`.

### 2.9 Shared Windows Daemon & Notification-Area Tray

Allows the Electron desktop app on Windows to attach to a persistent detached `t3` server daemon (surviving desktop window restarts) controlled by a lightweight native C# WinForms tray icon.

- **Shared protocol**: `packages/shared/src/custom/daemonChannel.ts` - Authenticated Windows named-pipe / Unix socket channel carrying multiplexed base64-framed telemetry (`5 `) and browser-channel (`7 `) streams plus `probe`/`attach`/`stop` commands.
- **Desktop**: `apps/desktop/src/custom/daemon.ts` - DPAPI-encrypted shared secret file (atomic link creation), detached spawn passing bootstrap JSON over fd 3 (`T3CODE_CUSTOM_SHARED_DAEMON=1`, `T3CODE_DAEMON_TRAY=<path>`), and `--daemon-start` headless startup mode. Hooked into `DesktopApp.ts`, `DesktopLifecycle.ts`, `DesktopBackendManager.ts`, and `DesktopBackendConfiguration.ts`.
- **Server**: `apps/server/src/custom/desktopDaemon.ts` - Hosts the daemon pipe listener, swaps attached desktop telemetry/browser streams on reconnect (`DesktopTelemetryReceiver.ts`, `DesktopBrowserChannel.ts`), and binds the tray child to stdin so it exits cleanly with the daemon.
- **Native tray & build**: `native/windows-daemon-tray/Tray.cs` (C# 5 / .NET 4.0 `csc.exe`-compatible) built by `scripts/custom/windows-daemon-tray.ts` (hooked from `scripts/build-desktop-artifact.ts`). `scripts/prepare-workspace-ripgrep.ts` generates workspace `rg` shims.

### 2.10 CJK Markdown Strong Repair

Fixes CommonMark right-flanking emphasis failures when `**...**` wraps CJK punctuation (e.g., `**“中文”**` or `**（说明）**` adjacent to CJK characters).

- **Shared**: `packages/shared/src/markdownCjkStrong.ts` - Unified `TreeAdapter<N>` rewriter running in both MDAST and HAST pipelines (`packages/shared/src/markdownPipeline.ts`).
- **Tests**: `packages/shared/src/custom/markdownCjkStrong.test.ts`, `apps/web/src/markdown/custom/wordsHast.test.ts`.

### 2.11 Persistent Pairing & Privacy / Telemetry Disabling

- **Persistent pairing**: `apps/server/src/custom/pairing.ts` extends paired DPoP/bearer device sessions to `9999-12-31T23:59:59.999Z` (non-expiring until explicitly revoked) and preserves existing pairings across SQLite migrations (`apps/server/src/persistence/Migrations.ts`).
- **Privacy no-ops**:
  - `apps/server/src/custom/privacy.ts` - Disables analytics (`AnalyticsService`), OTLP tracing, native resource-monitor binary collection (`nativeTelemetryDisabled`), and idle lease polling (`disableIdleLeasePolling`).
  - `apps/web/src/custom/privacy.ts` & `apps/mobile/src/custom/privacy.ts` - Disables client tracing (`clientTracing.ts`, `tracing.ts`); `apps/mobile` removes `expo-observe`.
  - `apps/desktop/src/updates/DesktopUpdates.ts` & `DesktopTelemetryPublisher.ts` - Disables auto-update checks and background telemetry polling when there is no active diagnostics demand.

---

## 3. Custom RPCs, Guarded Scopes, Storage & Environment Variables

### Custom WebSocket RPCs (`packages/contracts/src/custom/rpcCustom.ts`)

| RPC Method                               | Type   | Guarded Scope           | Server Handler                               |
| ---------------------------------------- | ------ | ----------------------- | -------------------------------------------- |
| `orchestration.getThreadSessionMetrics`  | unary  | read                    | `wsCustom.ts` -> `ThreadSessionMetricsQuery` |
| `orchestration.getThreadContextDetails`  | unary  | read                    | `wsCustom.ts` -> `ThreadContextDetailsQuery` |
| `orchestration.setThreadPendingRollover` | unary  | `orchestration:operate` | `wsCustom.ts` -> `Orchestrator`              |
| `threadTranslation.observe`              | stream | read                    | `wsCustom.ts` -> `ThreadTranslation`         |
| `threadTranslation.control`              | unary  | `orchestration:operate` | `wsCustom.ts` -> `ThreadTranslation`         |
| `server.getTrafficSnapshot`              | unary  | read                    | `wsCustom.ts` -> `TrafficMonitorService`     |
| `server.diagnoseTraffic`                 | unary  | `orchestration:operate` | `wsCustom.ts` -> `TrafficMonitorService`     |
| `server.acknowledgeTrafficAlerts`        | unary  | `orchestration:operate` | `wsCustom.ts` -> `TrafficMonitorService`     |
| `server.resetTrafficCircuitBreaker`      | unary  | `orchestration:operate` | `wsCustom.ts` -> `TrafficMonitorService`     |

All RPC authorization scopes & instrumentation metadata stay synced via `apps/server/src/custom/rpcMetadata.ts` and `packages/contracts/src/clientRpcPermissions.ts`.

### Custom Disk Files & Env Vars

- `<stateDir>/context-policy.json` - Hot-reloaded JSON policy (`auxModel`, `context`, `rollover`, `notifications.bark`, `traffic`).
- `<stateDir>/translations.sqlite3` - Thread translation state, job queue, and memory checkpoints.
- `<stateDir>/traffic.sqlite3` - Minute traffic buckets, cold-start events, and traffic alerts.
- `T3CODE_CUSTOM_SHARED_DAEMON=1` - Enables shared detached daemon mode on Windows.
- `T3CODE_DAEMON_TRAY=<path>` - Path to compiled `t3-daemon-tray.exe` spawned by the daemon.
- `--daemon-start` (desktop CLI flag) - Ensures the shared daemon is running, waits for ready, then quits Electron.

---

## 4. Intentional Upstream Test Overrides (Keep Minimal)

Only **12 upstream test files** carry intentional minimal diffs (+27/-6 lines total) because fork behavior deliberately differs from upstream:

1. `apps/server/src/auth/EnvironmentAuth.test.ts` (+3/-1): Quarantines the 30-day session expiry test (`// oxfmt-ignore` keeps upstream body indentation); non-expiring pairing semantics are tested in `apps/server/src/auth/custom/EnvironmentAuth.test.ts`.
2. `apps/server/src/mcp/McpHttpServer.test.ts` (+1/-1): Passes `"preview"` capability to test preview tools (fork hides `preview_*` without capability; tested in `mcp/custom/McpHttpServer.test.ts`).
3. `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts` (+2/-0): Includes `VisionToolkit` (`peek_image`) in `CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS` parity assertion.
4. `apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts` (+4/-1): Expects `"t3-tool-exposure": "deferred"` HTTP header in Codex MCP config.
5. `apps/server/src/provider/AgentContextBudget.test.ts` (+1/-0): Expects `peek_image` with `anthropic/alwaysLoad: true`.
6. `apps/server/src/provider/AntigravityProvider.test.ts` (+1/-1): Expects `supportsConversationRollback: false`.
7. `apps/server/src/provider/Drivers/AntigravityDriver.test.ts` (+2/-0) & `antigravityAuthSupport.test.ts` (+8/-1): Expects `"--disable-telemetry"` spawn argument.
8. `apps/server/src/provider/AcpRegistrySessions.test.ts` (+2/-0): Stubs `syncBoundThread` & `followBoundThread` on mock `AgentSessionImporter`.
9. `apps/server/src/preview/PortScanner.test.ts` (+1/-1): Case-insensitive Windows `tasklist.exe` path comparison.
10. `apps/server/benchmarks/{transferBudgetV2,wireTransferBenchmark}.integration.test.ts` (+1/-0 each): Adds `separateTranslations: true` to satisfy `Required<...>`.

---

## 5. Upstream Sync Playbook & Verification Commands

When merging a new `upstream/main` tag into `custom`:

1. Keep upstream files as close to `upstream/main` as possible: resolve conflicts by re-applying the minimal hook call into the corresponding `custom/` module rather than porting custom logic back inline.
2. Re-check `packages/contracts/src/custom/rpcCustom.ts`, `apps/server/src/custom/rpcMetadata.ts`, and `apps/server/src/custom/wsCustom.ts` if upstream refactors RPC registration or `WsRpcGroup`.
3. Never delete `en.json`/`zh.json` custom keys, and preserve upstream key ordering in both files.
4. Note that `apps/server/src/orchestration-v2/custom/runtimeLayerCustom.ts` and `apps/server/src/custom/serverCustom.ts` wire all custom background services; check their layer dependencies if upstream changes `runtimeLayer.ts` or `server.ts`.

### Fast Verification Commands (Windows PowerShell)

```powershell
# Typecheck + lint + Effect diagnostics across all touched areas (must be 0 errors, 0 warnings)
.\node_modules\.bin\vp.cmd exec effect-tsgo vp check --no-fmt --no-error-on-unmatched-pattern apps/desktop/src apps/mobile/src apps/web/src apps/server/src packages/contracts packages/shared packages/client-runtime packages/provider-core packages/provider-acp packages/provider-pi packages/provider-cursor packages/provider-opencode scripts/custom

# Server custom test suites (all 10 consolidated custom files)
cd apps/server; ..\..\node_modules\.bin\vp.cmd test run src/orchestration-v2/custom/contextAndRetention.test.ts src/orchestration-v2/custom/runtimeAndAdapters.test.ts src/auth/custom/EnvironmentAuth.test.ts src/auxModel/AuxModelRouter.test.ts src/mcp/custom/McpHttpServer.test.ts src/notifications/BarkNotificationService.test.ts src/project/custom/AgentSessionImporter.test.ts src/provider/custom/providerCustom.test.ts src/traffic/TrafficMonitor.test.ts src/translation/translation.test.ts

# Web custom unit, React Compiler coverage, and browser tests
cd apps/web; ..\..\node_modules\.bin\vp.cmd test run src/reactCompilerCoverage.test.ts src/components/chat/custom/MessagesTimeline.logic.test.ts src/components/chat/custom/RolloverRevert.test.ts src/components/chat/custom/ThreadTranslation.test.ts src/components/custom/threadActionMenu.logic.test.ts src/markdown/custom/wordsHast.test.ts
cd apps/web; ..\..\node_modules\.bin\vp.cmd test run --project browser src/components/custom/ChatView.browser.test.tsx src/components/chat/custom/ComposerMetrics.browser.test.tsx src/components/AppSidebarLayout.browser.test.tsx

# Mobile React Compiler coverage & Desktop tests
cd apps/mobile; ..\..\node_modules\.bin\vp.cmd test run src/reactCompilerCoverage.test.ts
cd apps/desktop; ..\..\node_modules\.bin\vp.cmd test run src/app/DesktopApp.test.ts src/app/DesktopLifecycle.test.ts src/backend/DesktopBackendManager.test.ts src/telemetry/DesktopTelemetryPublisher.test.ts

# Packages custom tests
cd packages/contracts; ..\..\node_modules\.bin\vp.cmd test run --config ../../vite.config.ts --dir . src/custom/orchestrationV2.test.ts
cd packages/shared; ..\..\node_modules\.bin\vp.cmd test run --config ../../vite.config.ts --dir . src/custom/markdownCjkStrong.test.ts
cd packages/client-runtime; ..\..\node_modules\.bin\vp.cmd test run src/state/custom/stateCustom.test.ts
cd packages/provider-core; ..\..\node_modules\.bin\vp.cmd test run --config ../../vite.config.ts --dir . src/server/custom/providerCoreCustom.test.ts
```
