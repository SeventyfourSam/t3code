import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import {
  ThreadTranslationControl,
  ThreadTranslationError,
  ThreadTranslationObserveInput,
  ThreadTranslationState,
} from "../threadTranslation.ts";
import {
  TrafficAcknowledgeAlertsInput,
  TrafficAcknowledgeAlertsResult,
  TrafficAlertRecord,
  TrafficDiagnoseInput,
  TrafficOperationError,
  TrafficResetCircuitBreakerInput,
  TrafficResetCircuitBreakerResult,
  TrafficSnapshot,
  TrafficSnapshotInput,
} from "../traffic.ts";
import {
  CUSTOM_ORCHESTRATION_V2_WS_METHODS,
  CustomOrchestrationV2RpcSchemas,
  OrchestrationV2GetThreadContextDetailsError,
  OrchestrationV2GetThreadSessionMetricsError,
  OrchestrationV2SetThreadPendingRolloverError,
} from "./orchestrationV2Custom.ts";

export const CUSTOM_WS_METHODS = {
  threadTranslationObserve: "threadTranslation.observe",
  threadTranslationControl: "threadTranslation.control",
  serverGetTrafficSnapshot: "server.getTrafficSnapshot",
  serverDiagnoseTraffic: "server.diagnoseTraffic",
  serverAcknowledgeTrafficAlerts: "server.acknowledgeTrafficAlerts",
  serverResetTrafficCircuitBreaker: "server.resetTrafficCircuitBreaker",
} as const;

export const CUSTOM_CLIENT_GUARDED_RPC_SCOPES = {
  [CUSTOM_WS_METHODS.threadTranslationControl]: AuthOrchestrationOperateScope,
  [CUSTOM_ORCHESTRATION_V2_WS_METHODS.setThreadPendingRollover]: AuthOrchestrationOperateScope,
  [CUSTOM_WS_METHODS.serverDiagnoseTraffic]: AuthOrchestrationOperateScope,
  [CUSTOM_WS_METHODS.serverAcknowledgeTrafficAlerts]: AuthOrchestrationOperateScope,
  [CUSTOM_WS_METHODS.serverResetTrafficCircuitBreaker]: AuthOrchestrationOperateScope,
} as const;

const TrafficError = Schema.Union([EnvironmentAuthorizationError, TrafficOperationError]);
const TranslationError = Schema.Union([ThreadTranslationError, EnvironmentAuthorizationError]);

export const CustomWsRpcGroup = RpcGroup.make(
  Rpc.make(CUSTOM_WS_METHODS.serverGetTrafficSnapshot, {
    payload: TrafficSnapshotInput,
    success: TrafficSnapshot,
    error: TrafficError,
  }),
  Rpc.make(CUSTOM_WS_METHODS.serverDiagnoseTraffic, {
    payload: TrafficDiagnoseInput,
    success: TrafficAlertRecord,
    error: TrafficError,
  }),
  Rpc.make(CUSTOM_WS_METHODS.serverAcknowledgeTrafficAlerts, {
    payload: TrafficAcknowledgeAlertsInput,
    success: TrafficAcknowledgeAlertsResult,
    error: TrafficError,
  }),
  Rpc.make(CUSTOM_WS_METHODS.serverResetTrafficCircuitBreaker, {
    payload: TrafficResetCircuitBreakerInput,
    success: TrafficResetCircuitBreakerResult,
    error: TrafficError,
  }),
  Rpc.make(CUSTOM_ORCHESTRATION_V2_WS_METHODS.getThreadSessionMetrics, {
    payload: CustomOrchestrationV2RpcSchemas.getThreadSessionMetrics.input,
    success: CustomOrchestrationV2RpcSchemas.getThreadSessionMetrics.output,
    error: Schema.Union([
      OrchestrationV2GetThreadSessionMetricsError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(CUSTOM_ORCHESTRATION_V2_WS_METHODS.setThreadPendingRollover, {
    payload: CustomOrchestrationV2RpcSchemas.setThreadPendingRollover.input,
    success: CustomOrchestrationV2RpcSchemas.setThreadPendingRollover.output,
    error: Schema.Union([
      OrchestrationV2SetThreadPendingRolloverError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(CUSTOM_ORCHESTRATION_V2_WS_METHODS.getThreadContextDetails, {
    payload: CustomOrchestrationV2RpcSchemas.getThreadContextDetails.input,
    success: CustomOrchestrationV2RpcSchemas.getThreadContextDetails.output,
    error: Schema.Union([
      OrchestrationV2GetThreadContextDetailsError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(CUSTOM_WS_METHODS.threadTranslationObserve, {
    payload: ThreadTranslationObserveInput,
    success: ThreadTranslationState,
    error: TranslationError,
    stream: true,
  }),
  Rpc.make(CUSTOM_WS_METHODS.threadTranslationControl, {
    payload: ThreadTranslationControl,
    success: Schema.Void,
    error: TranslationError,
  }),
);
