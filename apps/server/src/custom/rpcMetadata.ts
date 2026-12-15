/**
 * Authorization scopes and observability aggregate buckets for custom fork WebSocket RPC methods.
 * Spread into upstream maps by `auth/RpcAuthorization.ts` (`CUSTOM_RPC_REQUIRED_SCOPES`) and `observability/RpcInstrumentation.ts`.
 * Every RPC handler exposed in `custom/wsCustom.ts` must stay registered here so scope checks and metrics buckets stay in sync.
 */
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
} from "@t3tools/contracts";

export const CUSTOM_RPC_REQUIRED_SCOPES = {
  [WS_METHODS.threadTranslationObserve]: AuthOrchestrationReadScope,
  [WS_METHODS.threadTranslationControl]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.getThreadSessionMetrics]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getThreadContextDetails]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetTrafficSnapshot]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverDiagnoseTraffic]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverAcknowledgeTrafficAlerts]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverResetTrafficCircuitBreaker]: AuthOrchestrationOperateScope,
} as const;

export const CUSTOM_RPC_AGGREGATES = {
  [WS_METHODS.threadTranslationObserve]: "orchestrationV2",
  [WS_METHODS.threadTranslationControl]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.getThreadSessionMetrics]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.setThreadPendingRollover]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadContextDetails]: "orchestration",
  [WS_METHODS.serverGetTrafficSnapshot]: "server",
  [WS_METHODS.serverDiagnoseTraffic]: "server",
  [WS_METHODS.serverAcknowledgeTrafficAlerts]: "server",
  [WS_METHODS.serverResetTrafficCircuitBreaker]: "server",
} as const;
