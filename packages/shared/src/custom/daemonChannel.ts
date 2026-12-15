// oxlint-disable effecttsgo/node-builtin-import -- Electron and the detached server share a local authenticated Windows pipe.

/**
 * Authenticated Windows named-pipe transport shared between Electron (`apps/desktop/src/custom/daemon.ts`)
 * and the detached server (`apps/server/src/custom/desktopDaemon.ts`). Multiplexes control and
 * telemetry/browser stdio streams over one single-client pipe using HMAC-SHA256 mutual auth.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";

export type DaemonAction = "attach" | "probe" | "stop";

const addr = (s: string) =>
  `\\\\.\\pipe\\t3code-daemon-${NodeCrypto.createHash("sha256").update(s).digest("hex").slice(0, 36)}`;
const hex24 = () => NodeCrypto.randomBytes(24).toString("hex");
const sign = (s: string, role: string, nonce: string, ch: string) =>
  NodeCrypto.createHmac("sha256", s).update(`${role}/${nonce}/${ch}`).digest("hex");
const verify = (s: string, role: string, nonce: string, ch: string, proof?: string) =>
  !!proof &&
  /^[a-f0-9]{64}$/.test(proof) &&
  NodeCrypto.timingSafeEqual(Buffer.from(proof), Buffer.from(sign(s, role, nonce, ch)));

function session(socket: NodeNet.Socket) {
  socket.setTimeout(8_000, () => socket.destroy());
  const reader = NodeReadline.createInterface({ input: socket, crlfDelay: Infinity });
  // Destroying a Windows pipe can emit close without the end event readline waits for.
  socket.once("close", () => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  const next = async () => {
    const { done, value } = await lines.next();
    if (done) throw new Error("The daemon connection closed.");
    return value;
  };
  return { lines, next };
}

// Mutual challenge-response handshake: client sends 24-byte hex nonce, server proves `daemon` role
// with fresh challenge, client signs `action` (`attach|probe|stop`), server replies `<pid> <port>`.
export async function connectDaemon(secret: string, action: DaemonAction) {
  const socket = NodeNet.createConnection(addr(secret));
  try {
    const { lines, next } = session(socket);
    const nonce = hex24();
    socket.write(`${nonce}\n`);
    const [ch, proof] = (await next()).split(" ");
    if (!ch || !verify(secret, "daemon", nonce, ch, proof)) {
      throw new Error("Daemon identity verification failed.");
    }
    socket.write(`${action} ${sign(secret, action, nonce, ch)}\n`);
    const [pid, port] = (await next()).split(" ").map(Number);
    if (!pid || !port) throw new Error("Invalid daemon endpoint.");
    socket.setTimeout(0);
    if (action !== "attach") socket.end();
    return { socket, lines, pid, port };
  } catch (cause) {
    socket.destroy();
    throw cause;
  }
}

export function startDaemonChannel(secret: string, port: number) {
  // Line-delimited `<fd> <base64>\n` framing bridges detached server pipes over the socket:
  // client -> server uses fd 4 (telemetry) and fd 6 (browser); server -> client uses fd 5 (control,
  // replaying cached `serverReady` on re-attach) and fd 7 (browser commands), plus plain `"stop"`.
  const inputs = new Map([4, 6].map((fd) => [fd, new NodeStream.PassThrough()]));
  const events = new EventTarget();
  const sockets = new Set<NodeNet.Socket>();
  let client: NodeNet.Socket | undefined;
  let ready = false;
  const write = (fd: number, payload: Uint8Array) =>
    client?.write(`${fd} ${Buffer.from(payload).toString("base64")}\n`);
  const readyMsg = Buffer.from('{"version":1,"type":"serverReady"}\n');
  const detach = () => {
    client = undefined;
    events.dispatchEvent(new Event("detach"));
  };
  const requestShutdown = () => {
    const stop = () => process.emit("SIGTERM");
    if (client && !client.destroyed) client.write("stop\n", stop);
    else stop();
  };
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      if (client === socket) detach();
    });
    void (async () => {
      const { next, lines } = session(socket);
      const nonce = await next();
      if (!/^[a-f0-9]{48}$/.test(nonce)) return;
      const ch = hex24();
      socket.write(`${ch} ${sign(secret, "daemon", nonce, ch)}\n`);
      const [action, proof] = (await next()).split(" ");
      if (
        !action ||
        !/^(attach|probe|stop)$/.test(action) ||
        !verify(secret, action, nonce, ch, proof)
      )
        return;
      socket.write(`${process.pid} ${port}\n`);
      if (action === "stop") return void socket.end(requestShutdown);
      if (action === "probe") return;
      if (client) {
        client.destroy();
        detach();
      }
      client = socket;
      socket.setTimeout(0);
      if (ready) write(5, readyMsg);
      for await (const line of lines) {
        const fd = Number(line[0]);
        if (line[1] !== " " || !inputs.has(fd)) break;
        inputs.get(fd)!.write(Buffer.from(line.slice(2), "base64"));
      }
    })()
      .catch(() => undefined)
      .finally(() => socket.end());
  });
  return {
    events,
    isAttached: () => client !== undefined && !client.destroyed,
    requestShutdown,
    listen: () =>
      new Promise<void>((res, rej) =>
        server.once("error", rej).listen(addr(secret), () => {
          server.off("error", rej);
          res();
        }),
      ),
    input: (fd: number) => inputs.get(fd)!,
    write(fd: number, payload: Buffer) {
      if (fd === 5 && payload.includes('"type":"serverReady"')) ready = true;
      write(fd, payload);
    },
    close() {
      for (const s of sockets) s.destroy();
      for (const i of inputs.values()) i.destroy();
      server.close();
    },
  };
}
