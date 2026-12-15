// oxlint-disable effecttsgo/node-builtin-import -- The Windows notification area is owned by a WinForms child bound to the daemon's stdin.

/**
 * Shared-daemon bridge and Windows tray helper lifecycle for desktop mode (`T3CODE_CUSTOM_SHARED_DAEMON=1`).
 * Hooked from `preview/DesktopBrowserChannel.ts` and `resourceTelemetry/DesktopTelemetryReceiver.ts`.
 * Wraps `@t3tools/shared/custom/daemon-channel` in a process singleton and resets UI-attached state on client detach.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import { startDaemonChannel } from "@t3tools/shared/custom/daemon-channel";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { ServerConfig } from "../config.ts";

function makeBridge(secret: string, port: number, home: string) {
  const ch = startDaemonChannel(secret, port);
  let closeTray: (() => void) | undefined;
  return {
    ...ch,
    async listen() {
      await ch.listen();
      const file = process.env.T3CODE_DAEMON_TRAY;
      if (!file) return;
      // Bind the WinForms tray child to daemon stdin EOF (auto-exits on daemon death) and accept `"stop"` lines to trigger shutdown.
      const tray = NodeChildProcess.spawn(file, ["--tray", process.execPath, home], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const lines = NodeReadline.createInterface({ input: tray.stdout });
      lines.on("line", (l) => l === "stop" && ch.requestShutdown());
      tray.stdin.on("error", () => {});
      try {
        await new Promise<void>((res, rej) => {
          tray.once("error", rej);
          tray.once("spawn", res);
        });
      } catch (err) {
        lines.close();
        ch.close();
        throw err;
      }
      closeTray = () => {
        lines.close();
        tray.stdin.end();
      };
    },
    close() {
      closeTray?.();
      ch.close();
      bridge = undefined;
    },
  };
}

export type DesktopDaemonBridge = ReturnType<typeof makeBridge>;
let bridge: DesktopDaemonBridge | undefined;

export const desktopDaemon = (c: ServerConfig["Service"]): DesktopDaemonBridge | undefined =>
  process.env.T3CODE_CUSTOM_SHARED_DAEMON === "1" &&
  c.mode === "desktop" &&
  c.desktopBootstrapSecret
    ? (bridge ??= makeBridge(c.desktopBootstrapSecret, c.port, c.baseDir))
    : undefined;

// On desktop UI detach from the persistent daemon, mark the latest power snapshot stale and stop telemetry health.
export const watchTelemetryDetach = <
  S extends { readonly power: Record<string, unknown> },
  H extends { readonly status: string },
>(
  daemon: DesktopDaemonBridge,
  mutex: Semaphore.Semaphore,
  latest: Ref.Ref<Option.Option<S>>,
  changes: PubSub.PubSub<S>,
  updateHealth: (fn: (s: H) => H) => Effect.Effect<void>,
) =>
  Stream.fromEventListener(daemon.events, "detach").pipe(
    Stream.runForEach(() =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const cur = yield* Ref.get(latest);
          if (Option.isSome(cur)) {
            const snap = { ...cur.value, power: { ...cur.value.power, stale: true } };
            yield* Ref.set(latest, Option.some(snap));
            yield* PubSub.publish(changes, snap);
          }
          yield* updateHealth((s) => ({ ...s, status: "stopped" }));
        }),
      ),
    ),
    Effect.forkScoped,
  );

// On desktop UI detach, drop all attached browser tab state, shut down inbound queues, and notify subscribers.
export const watchBrowserDetach = <K>(
  detach: Stream.Stream<unknown>,
  attachedTabs: Map<string, K>,
  shownTabs: Map<string, boolean>,
  loadFailures: Map<string, unknown>,
  inbound: Map<string, Queue.Queue<string>>,
  changes: PubSub.PubSub<{ key: K; attached: boolean }>,
) =>
  detach.pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const tabs = [...attachedTabs.values()];
        attachedTabs.clear();
        shownTabs.clear();
        loadFailures.clear();
        for (const q of inbound.values()) yield* Queue.shutdown(q);
        for (const key of tabs) yield* PubSub.publish(changes, { key, attached: false });
      }),
    ),
    Effect.forkScoped,
  );
