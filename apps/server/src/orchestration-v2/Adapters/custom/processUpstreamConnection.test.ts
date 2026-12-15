import { describe, expect, it } from "@effect/vitest";

import {
  extractProxyPorts,
  isUpstreamRemote,
  parseLsofEstablishedRemotes,
  parseNetstatEstablishedRemotes,
} from "../processUpstreamConnection.ts";

describe("processUpstreamConnection", () => {
  it("parses established Windows netstat remotes for the target PID only", () => {
    const sample = [
      "Active Connections",
      "",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:54321        127.0.0.1:3773         ESTABLISHED     4242",
      "  TCP    198.18.0.1:54322       198.18.0.55:443        ESTABLISHED     4242",
      "  TCP    198.18.0.1:54323       104.18.32.47:443       CLOSE_WAIT      4242",
      "  TCP    [::1]:54324            [2606:4700::1]:443     ESTABLISHED     4242",
      "  TCP    198.18.0.1:54325       1.1.1.1:443            ESTABLISHED     9999",
    ].join("\r\n");

    expect(parseNetstatEstablishedRemotes(sample, 4242)).toEqual([
      { host: "127.0.0.1", port: 3773 },
      { host: "198.18.0.55", port: 443 },
      { host: "2606:4700::1", port: 443 },
    ]);
  });

  it("parses established lsof remotes on macOS/Linux", () => {
    const sample = [
      "COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
      "codex   12345  yhy   19u  IPv4 0x1234567890abcdef      0t0  TCP 127.0.0.1:51234->127.0.0.1:3773 (ESTABLISHED)",
      "codex   12345  yhy   20u  IPv4 0x1234567890abcde0      0t0  TCP 198.18.0.1:51235->198.18.0.88:443 (ESTABLISHED)",
      "codex   12345  yhy   21u  IPv6 0x1234567890abcde1      0t0  TCP [::1]:51236->[2606:4700::6812:202f]:443 (ESTABLISHED)",
    ].join("\n");

    expect(parseLsofEstablishedRemotes(sample)).toEqual([
      { host: "127.0.0.1", port: 3773 },
      { host: "198.18.0.88", port: 443 },
      { host: "2606:4700::6812:202f", port: 443 },
    ]);
  });

  it("distinguishes upstream endpoints from local MCP sockets and honors local proxy ports", () => {
    const proxyPorts = extractProxyPorts({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://localhost:7891",
      ALL_PROXY: "socks5://10.0.0.2:1080",
    });
    expect([...proxyPorts]).toEqual([7890, 7891]);

    expect(isUpstreamRemote({ host: "198.18.0.55", port: 443 }, { proxyPorts })).toBe(true);
    expect(isUpstreamRemote({ host: "2606:4700::1", port: 443 }, { proxyPorts })).toBe(true);
    expect(isUpstreamRemote({ host: "127.0.0.1", port: 3773 }, { proxyPorts })).toBe(false);
    expect(isUpstreamRemote({ host: "127.0.0.1", port: 7890 }, { proxyPorts })).toBe(true);
    expect(
      isUpstreamRemote(
        { host: "127.0.0.1", port: 7890 },
        { proxyPorts, ignoredLoopbackPorts: new Set([7890]) },
      ),
    ).toBe(false);
  });
});
