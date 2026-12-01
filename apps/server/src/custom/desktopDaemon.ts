// @effect-diagnostics nodeBuiltinImport:off -- The Windows notification area is owned by a WinForms child bound to the daemon's stdin.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import { startDaemonChannel } from "@t3tools/shared/custom/daemon-channel";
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

let bridge: ReturnType<typeof makeBridge> | undefined;

export function desktopDaemon(config: ServerConfig["Service"]) {
  if (
    process.env.T3CODE_CUSTOM_SHARED_DAEMON !== "1" ||
    config.mode !== "desktop" ||
    !config.desktopBootstrapSecret
  )
    return undefined;
  return (bridge ??= makeBridge(config.desktopBootstrapSecret, config.port, config.baseDir));
}
