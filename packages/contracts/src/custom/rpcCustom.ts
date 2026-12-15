/**
 * Custom WebSocket RPC method names, client permission scopes, and Effect RpcGroup definitions for
 * thread translation, session/context inspection, and traffic monitoring. Merged into upstream
 * `rpc.ts` (`WS_METHODS`, `WsRpcGroup`) and `clientRpcPermissions.ts` (`CLIENT_GUARDED_RPC_SCOPES`).
 */
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Auth from "../auth.ts";
import * as Tr from "../threadTranslation.ts";
import * as T from "../traffic.ts";
import * as O from "./orchestrationV2Custom.ts";

export const CUSTOM_WS_METHODS = {
  threadTranslationObserve: "threadTranslation.observe",
  threadTranslationControl: "threadTranslation.control",
  serverGetTrafficSnapshot: "server.getTrafficSnapshot",
  serverDiagnoseTraffic: "server.diagnoseTraffic",
  serverAcknowledgeTrafficAlerts: "server.acknowledgeTrafficAlerts",
  serverResetTrafficCircuitBreaker: "server.resetTrafficCircuitBreaker",
} as const;

const M = CUSTOM_WS_METHODS;
const OM = O.CUSTOM_ORCHESTRATION_V2_WS_METHODS;
const OS = O.CustomOrchestrationV2RpcSchemas;
const Op = Auth.AuthOrchestrationOperateScope;
const AuthErr = Auth.EnvironmentAuthorizationError;

// Every mutating custom RPC must declare a scope here so client-runtime gates UI controls via
// `permissionAtom` while the server still enforces authorization independently.
export const CUSTOM_CLIENT_GUARDED_RPC_SCOPES = {
  [M.threadTranslationControl]: Op,
  [OM.setThreadPendingRollover]: Op,
  [M.serverDiagnoseTraffic]: Op,
  [M.serverAcknowledgeTrafficAlerts]: Op,
  [M.serverResetTrafficCircuitBreaker]: Op,
} as const;

type S = Schema.Top;
const TErr = Schema.Union([AuthErr, T.TrafficOperationError]);
const TrErr = Schema.Union([Tr.ThreadTranslationError, AuthErr]);
const mk = <const Tag extends string, P extends S, R extends S, E extends S>(
  tag: Tag,
  payload: P,
  success: R,
  error: E,
) => Rpc.make(tag, { payload, success, error });
const oRpc = <const Tag extends string, P extends S, R extends S, E extends S>(
  tag: Tag,
  io: { readonly input: P; readonly output: R },
  err: E,
) => mk(tag, io.input, io.output, Schema.Union([err, AuthErr]));

export const CustomWsRpcGroup = RpcGroup.make(
  mk(M.serverGetTrafficSnapshot, T.TrafficSnapshotInput, T.TrafficSnapshot, TErr),
  mk(M.serverDiagnoseTraffic, T.TrafficDiagnoseInput, T.TrafficAlertRecord, TErr),
  mk(
    M.serverAcknowledgeTrafficAlerts,
    T.TrafficAcknowledgeAlertsInput,
    T.TrafficAcknowledgeAlertsResult,
    TErr,
  ),
  mk(
    M.serverResetTrafficCircuitBreaker,
    T.TrafficResetCircuitBreakerInput,
    T.TrafficResetCircuitBreakerResult,
    TErr,
  ),
  oRpc(
    OM.getThreadSessionMetrics,
    OS.getThreadSessionMetrics,
    O.OrchestrationV2GetThreadSessionMetricsError,
  ),
  oRpc(
    OM.setThreadPendingRollover,
    OS.setThreadPendingRollover,
    O.OrchestrationV2SetThreadPendingRolloverError,
  ),
  oRpc(
    OM.getThreadContextDetails,
    OS.getThreadContextDetails,
    O.OrchestrationV2GetThreadContextDetailsError,
  ),
  Rpc.make(M.threadTranslationObserve, {
    payload: Tr.ThreadTranslationObserveInput,
    success: Tr.ThreadTranslationState,
    error: TrErr,
    stream: true,
  }),
  mk(M.threadTranslationControl, Tr.ThreadTranslationControl, Schema.Void, TrErr),
);
