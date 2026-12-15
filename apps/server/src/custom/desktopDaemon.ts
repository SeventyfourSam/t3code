// oxlint-disable effecttsgo/node-builtin-import -- The Windows notification area is owned by a WinForms child bound to the daemon's stdin.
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
  const channel = startDaemonChannel(secret, port);
  let closeTray: (() => void) | undefined;
  return {
    ...channel,
    async listen() {
      await channel.listen();
      const file = process.env.T3CODE_DAEMON_TRAY;
      if (!file) return;
      const tray = NodeChildProcess.spawn(file, ["--tray", process.execPath, home], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const lines = NodeReadline.createInterface({ input: tray.stdout });
      lines.on("line", (line) => {
        if (line === "stop") channel.requestShutdown();
      });
      tray.stdin.on("error", () => {});
      try {
        await new Promise<void>((resolve, reject) => {
          tray.once("error", reject);
          tray.once("spawn", resolve);
        });
      } catch (error) {
        lines.close();
        channel.close();
        throw error;
      }
      closeTray = () => {
        lines.close();
        tray.stdin.end();
      };
    },
    close() {
      closeTray?.();
      channel.close();
      bridge = undefined;
    },
  };
}

export type DesktopDaemonBridge = ReturnType<typeof makeBridge>;

let bridge: DesktopDaemonBridge | undefined;

export function desktopDaemon(config: ServerConfig["Service"]): DesktopDaemonBridge | undefined {
  if (
    process.env.T3CODE_CUSTOM_SHARED_DAEMON !== "1" ||
    config.mode !== "desktop" ||
    !config.desktopBootstrapSecret
  ) {
    return undefined;
  }
  return (bridge ??= makeBridge(config.desktopBootstrapSecret, config.port, config.baseDir));
}

export const watchTelemetryDetach = <
  S extends { readonly power: Record<string, unknown> },
  H extends { readonly status: string },
>(
  daemon: DesktopDaemonBridge,
  snapshotMutex: Semaphore.Semaphore,
  latest: Ref.Ref<Option.Option<S>>,
  changes: PubSub.PubSub<S>,
  updateHealth: (fn: (state: H) => H) => Effect.Effect<void>,
) =>
  Stream.fromEventListener(daemon.events, "detach").pipe(
    Stream.runForEach(() =>
      snapshotMutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(latest);
          if (Option.isSome(current)) {
            const snapshot = {
              ...current.value,
              power: { ...current.value.power, stale: true },
            };
            yield* Ref.set(latest, Option.some(snapshot));
            yield* PubSub.publish(changes, snapshot);
          }
          yield* updateHealth((state) => ({ ...state, status: "stopped" }));
        }),
      ),
    ),
    Effect.forkScoped,
  );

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
        for (const queue of inbound.values()) yield* Queue.shutdown(queue);
        for (const key of tabs) yield* PubSub.publish(changes, { key, attached: false });
      }),
    ),
    Effect.forkScoped,
  );
