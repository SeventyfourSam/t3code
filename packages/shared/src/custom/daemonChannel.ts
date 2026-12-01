// @effect-diagnostics nodeBuiltinImport:off -- Electron and the detached server share a local authenticated Windows pipe.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";

export type DaemonAction = "attach" | "probe" | "stop";

function address(secret: string) {
  return (
    "\\\\.\\pipe\\t3code-daemon-" +
    NodeCrypto.createHash("sha256").update(secret).digest("hex").slice(0, 36)
  );
}

function signature(secret: string, role: string, nonce: string, challenge: string) {
  return NodeCrypto.createHmac("sha256", secret)
    .update([role, nonce, challenge].join("/"))
    .digest("hex");
}

function matches(expected: string, received: string | undefined) {
  return (
    received !== undefined &&
    /^[a-f0-9]{64}$/.test(received) &&
    NodeCrypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected))
  );
}

function session(socket: NodeNet.Socket) {
  socket.setTimeout(8_000, () => socket.destroy());
  const reader = NodeReadline.createInterface({ input: socket, crlfDelay: Infinity });
  // Destroying a Windows pipe can emit close without the end event readline waits for.
  socket.once("close", () => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  const next = async () => {
    const line = await lines.next();
    if (line.done) throw new Error("The daemon connection closed.");
    return line.value;
  };
  return { lines, next };
}

export async function connectDaemon(secret: string, action: DaemonAction) {
  const socket = NodeNet.createConnection(address(secret));
  try {
    const { lines, next } = session(socket);
    const nonce = NodeCrypto.randomBytes(24).toString("hex");
    socket.write(nonce + "\n");
    const [challenge, proof] = (await next()).split(" ");
    if (!challenge || !matches(signature(secret, "daemon", nonce, challenge), proof)) {
      throw new Error("Daemon identity verification failed.");
    }
    socket.write(action + " " + signature(secret, action, nonce, challenge) + "\n");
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
  const inputs = new Map([4, 6].map((fd) => [fd, new NodeStream.PassThrough()]));
  const events = new EventTarget();
  let client: NodeNet.Socket | undefined;
  let ready = false;
  const write = (fd: number, payload: Uint8Array) => {
    client?.write(fd + " " + Buffer.from(payload).toString("base64") + "\n");
  };
  const readyMessage = Buffer.from('{"version":1,"type":"serverReady"}\n');
  function requestShutdown() {
    const stop = () => {
      process.emit("SIGTERM");
    };
    if (client && !client.destroyed) client.write("stop\n", stop);
    else stop();
  }
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      if (client === socket) {
        client = undefined;
        events.dispatchEvent(new Event("detach"));
      }
    });
    const serve = async () => {
      const { next, lines } = session(socket);
      const nonce = await next();
      if (!/^[a-f0-9]{48}$/.test(nonce)) return;
      const challenge = NodeCrypto.randomBytes(24).toString("hex");
      socket.write(challenge + " " + signature(secret, "daemon", nonce, challenge) + "\n");
      const [action, proof] = (await next()).split(" ");
      if (
        !action ||
        !["attach", "probe", "stop"].includes(action) ||
        !matches(signature(secret, action, nonce, challenge), proof)
      )
        return;
      socket.write(process.pid + " " + port + "\n");
      if (action === "stop") {
        socket.end(requestShutdown);
        return;
      }
      if (action === "probe") return;
      if (client) {
        client.destroy();
        events.dispatchEvent(new Event("detach"));
      }
      client = socket;
      socket.setTimeout(0);
      if (ready) write(5, readyMessage);
      for await (const line of lines) {
        const fd = Number(line[0]);
        if (line[1] !== " " || !inputs.has(fd)) break;
        inputs.get(fd)!.write(Buffer.from(line.slice(2), "base64"));
      }
    };
    void serve()
      .catch(() => undefined)
      .finally(() => socket.end());
  });
  return {
    events,
    isAttached: () => client !== undefined && !client.destroyed,
    requestShutdown,
    listen: () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(address(secret), () => {
          server.removeListener("error", reject);
          resolve();
        });
      }),
    input: (fd: number) => inputs.get(fd)!,
    write(fd: number, payload: Buffer) {
      if (fd === 5 && payload.includes('"type":"serverReady"')) ready = true;
      write(fd, payload);
    },
    close() {
      for (const socket of sockets) socket.destroy();
      for (const input of inputs.values()) input.destroy();
      server.close();
    },
  };
}
