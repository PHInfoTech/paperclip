import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { discoverPiMcpToolNames, piMcpExtensionSource, preparePiMcpExtension } from "./mcp-extension.js";

const server = { name: "PHInfoTech RAG", url: "https://mcp.example/rag", token: "tok-1", connectionId: "c1" };

const originalRunToken = process.env.PAPERCLIP_API_KEY;

afterEach(() => {
  if (originalRunToken === undefined) delete process.env.PAPERCLIP_API_KEY;
  else process.env.PAPERCLIP_API_KEY = originalRunToken;
});

describe("pi MCP extension", () => {
  it("embeds the servers and exposes a default extension factory", () => {
    const source = piMcpExtensionSource([server]);
    expect(source).toContain("https://mcp.example/rag");
    expect(source).toContain("export default function paperclipMcp");
    expect(source).not.toContain("connectionId");
  });

  it("writes an owner-only extension file and cleans it up", async () => {
    const prepared = await preparePiMcpExtension([server]);
    expect((await fs.stat(prepared.extensionPath)).mode & 0o777).toBe(0o600);
    await prepared.cleanup();
    await expect(fs.stat(prepared.directory)).rejects.toThrow();
  });

  it("discovers the tool names Pi's --tools allowlist needs", async () => {
    const mcp = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const m = body ? JSON.parse(body) : {};
        if (m.id === undefined) { res.writeHead(202); return res.end(); }
        const result = m.method === "tools/list"
          ? { tools: [{ name: "search-project-context", inputSchema: { type: "object" } }] }
          : { protocolVersion: "2025-06-18", capabilities: {} };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const { port } = mcp.address() as { port: number };
    const prepared = await preparePiMcpExtension([{ ...server, url: `http://127.0.0.1:${port}/` }]);
    try {
      expect(await discoverPiMcpToolNames(prepared.extensionPath)).toEqual(["phinfotech_rag__search-project-context"]);
    } finally {
      await prepared.cleanup();
      mcp.close();
    }
  });

  type RegisteredTool = { execute: (_id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> };

  async function loadExtension(extensionPath: string) {
    return await import(pathToFileURL(extensionPath).href) as {
      default: (pi: unknown) => void;
    };
  }

  async function startFakeGateway(input: { accepts: (token: string, method: string | undefined) => boolean }) {
    const seenTokens: string[] = [];
    const mcp = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
        const message = body ? JSON.parse(body) : {};
        seenTokens.push(token);
        if (!input.accepts(token, message.method)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "expired" }));
          return;
        }
        if (message.id === undefined) { res.writeHead(202); res.end(); return; }
        const result = message.method === "tools/list"
          ? { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] }
          : message.method === "tools/call"
          ? { content: [{ type: "text", text: "ok" }] }
          : { protocolVersion: "2025-06-18", capabilities: {} };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    return { mcp, seenTokens, url: `http://127.0.0.1:${(mcp.address() as { port: number }).port}/` };
  }

  async function startRefreshEndpoint(token: () => string) {
    const calls: { authorization: string | undefined; body: unknown }[] = [];
    const refresh = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        calls.push({ authorization: req.headers.authorization, body: body ? JSON.parse(body) : null });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ token: token(), expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() }));
      });
    });
    await new Promise<void>((resolve) => refresh.listen(0, "127.0.0.1", resolve));
    return { refresh, calls, url: `http://127.0.0.1:${(refresh.address() as { port: number }).port}/refresh` };
  }

  async function runTool(input: {
    token: string;
    expiresAt: string;
    accepts: (token: string, method: string | undefined) => boolean;
    refreshedToken: string;
  }) {
    process.env.PAPERCLIP_API_KEY = "run-jwt";
    const gateway = await startFakeGateway({ accepts: input.accepts });
    const refresh = await startRefreshEndpoint(() => input.refreshedToken);
    const prepared = await preparePiMcpExtension([{
      ...server,
      url: gateway.url,
      token: input.token,
      refreshUrl: refresh.url,
      gatewayPublicId: "gw_refresh_test",
      expiresAt: input.expiresAt,
    }]);
    try {
      const mod = await loadExtension(prepared.extensionPath);
      const tools = new Map<string, RegisteredTool>();
      let sessionStart: (() => Promise<void>) | undefined;
      const pi = {
        on(event: string, handler: () => Promise<void>) { if (event === "session_start") sessionStart = handler; },
        registerTool(tool: RegisteredTool & { name: string }) { tools.set(tool.name, tool); },
        setActiveTools() {},
        getActiveTools() { return []; },
      };
      mod.default(pi);
      await sessionStart?.();
      return { gateway, refresh, tools };
    } finally {
      await prepared.cleanup();
    }
  }

  it("refreshes an expired bearer once and retries the call", async () => {
    // The embedded token still works for discovery; it expires before the call,
    // which is the production shape (a run outliving its token).
    const accepts = (token: string, method: string | undefined) =>
      method === "tools/call" ? token === "fresh-token" : token === "stale-token";
    const { gateway, refresh, tools } = await runTool({
      token: "stale-token",
      // Far enough away that only the 401 path refreshes.
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      accepts,
      refreshedToken: "fresh-token",
    });
    try {
      const result = await tools.get("phinfotech_rag__echo")!.execute("call-1", {});
      expect(result.content[0]!.text).toBe("ok");
      expect(gateway.seenTokens.at(-2)).toBe("stale-token");
      expect(gateway.seenTokens.at(-1)).toBe("fresh-token");
      expect(refresh.calls).toHaveLength(1);
      expect(refresh.calls[0]!.authorization).toBe("Bearer run-jwt");
      expect(refresh.calls[0]!.body).toEqual({ gatewayPublicId: "gw_refresh_test" });
    } finally {
      gateway.mcp.close();
      refresh.refresh.close();
    }
  });

  it("refreshes before expiry instead of sending a token the gateway would reject", async () => {
    const { gateway, refresh, tools } = await runTool({
      token: "stale-token",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      accepts: (token) => token === "fresh-token",
      refreshedToken: "fresh-token",
    });
    try {
      expect((await tools.get("phinfotech_rag__echo")!.execute("call-2", {})).content[0]!.text).toBe("ok");
      expect(gateway.seenTokens).not.toContain("stale-token");
      expect(refresh.calls).toHaveLength(1);
    } finally {
      gateway.mcp.close();
      refresh.refresh.close();
    }
  });

  it("fails closed after one refresh when the replacement is also rejected", async () => {
    const { gateway, refresh, tools } = await runTool({
      token: "stale-token",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      accepts: (token, method) => method === "tools/call" ? false : token === "stale-token",
      refreshedToken: "still-rejected",
    });
    try {
      await expect(tools.get("phinfotech_rag__echo")!.execute("call-3", {}))
        .rejects.toThrow("responded HTTP 401");
      expect(refresh.calls).toHaveLength(1);
      expect(gateway.seenTokens.slice(-2)).toEqual(["stale-token", "still-rejected"]);
    } finally {
      gateway.mcp.close();
      refresh.refresh.close();
    }
  });

  it("discovers tool names with a run token when the embedded bearer is already expired", async () => {
    process.env.PAPERCLIP_API_KEY = "";
    const gateway = await startFakeGateway({ accepts: (token) => token === "fresh-token" });
    const refresh = await startRefreshEndpoint(() => "fresh-token");
    const prepared = await preparePiMcpExtension([{
      ...server,
      url: gateway.url,
      token: "stale-token",
      refreshUrl: refresh.url,
      gatewayPublicId: "gw_refresh_test",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    }]);
    try {
      await expect(discoverPiMcpToolNames(prepared.extensionPath, { runToken: "run-jwt" }))
        .resolves.toEqual(["phinfotech_rag__echo"]);
      expect(refresh.calls).toHaveLength(1);
      expect(refresh.calls[0]!.authorization).toBe("Bearer run-jwt");
    } finally {
      await prepared.cleanup();
      gateway.mcp.close();
      refresh.refresh.close();
    }
  });
});
