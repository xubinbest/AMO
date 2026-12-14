import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { McpServerSpec, ModelProfile } from "@amo-studio/protocol";
import { listenInStudioRange, removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { HostService } from "../../service.js";
import { startHostServer, type HostServer } from "../../http/server.js";
import { Store } from "../../store/store.js";
import { clientAuth } from "./gateway.js";

const profiles: ModelProfile[] = [{ id: "test", label: "Test", runtime: "codex", provider: "amo-ds", model: "test" }];
let root: string, url: string, service: HostService, servers: FakeServers, host: HostServer, remote: Server;
const secrets: Record<string, string> = {};
const incoming: string[] = [];
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-mcp-proxy-"));
  servers = new FakeServers(profiles);
  const store = new Store(join(root, "studio.db"));
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { credentials: new StaticCredentialReader(secrets) });
  host = await startHostServer({ service, token: "test-host", mcpToken: "test-mcp" });
  incoming.length = 0;
  remote = createServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    incoming.push(req.headers.authorization ?? "");
    if (req.headers.authorization !== "Bearer upstream-private") return void res.writeHead(401).end("upstream-private");
    let data = "";
    for await (const chunk of req) data += chunk;
    const { id, method, params } = JSON.parse(data);
    if (id === undefined) return void res.writeHead(202).end();
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "read", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "ok" }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await listenInStudioRange(remote);
  url = "http://127.0.0.1:" + (remote.address() as { port: number }).port + "/mcp";
});
afterEach(async () => {
  await host.close();
  remote.closeAllConnections();
  await new Promise<void>((resolve) => remote.close(() => resolve()));
  await servers.close();
  service.store.close();
  removeTempDir(root);
});
const spec = (): McpServerSpec => ({ type: "http", url, headers: { Authorization: "Bearer upstream-private" } });

it("uses scoped credentials, observes real tool calls and revokes grants on disable", async () => {
  const s = service.mcp.create({ name: "gorilla", spec: spec() });
  const local = service.mcp.codexServers().gorilla!;
  expect(service.mcp.networkTargets()).toEqual([{ id: s.id, name: "gorilla", address: new URL(url).origin }]);
  const port = await service.mcp.port(s.id, new URL(url).origin);
  expect(port.status).toBe("ok");
  expect(() => service.mcp.port(s.id, "https://example.org")).toThrow("地址已变化");
  expect(local.url).toContain(host.url + "/mcp/gateway/");
  expect(JSON.stringify(local)).not.toContain("upstream-private");
  const auth = local.headers!;
  expect((await fetch(host.url + "/api/mcp", { headers: auth })).status).toBe(401);
  expect((await fetch(local.url!, { headers: { Authorization: "Bearer test-mcp" } })).status).toBe(403);
  expect((await fetch(local.url!, { headers: { ...auth, Origin: "https://example.org" } })).status).toBe(403);
  const other = service.mcp.create({ name: "another", spec: spec() });
  expect((await fetch(local.url!.replace(s.id, other.id), { headers: auth })).status).toBe(403);
  const transport = new StreamableHTTPClientTransport(new URL(local.url!), { requestInit: { headers: auth } });
  const client = new Client({ name: "amo-test", version: "1" });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools[0]?.name).toBe("read");
    expect((await client.callTool({ name: "read" })).content).toEqual([{ type: "text", text: "ok" }]);
    const draft = { workspaceId: service.commonWorkspace().id };
    for (const kind of ["agy", "dsh", "claude"] as const) {
      const launched = service.mcp.launch(draft, false, kind).explicit.gorilla!;
      expect(launched.url).toBe(local.url);
      expect(launched.headers).not.toEqual(auth);
      expect((await fetch(launched.url!, { headers: { ...launched.headers, "Mcp-Session-Id": transport.sessionId! } })).status).toBe(404);
    }
    expect(service.mcp.state().entries[0]?.gateway?.checks.codex?.detail).toBe("工具调用成功");
    expect((await service.mcp.check(s.id)).status).toBe("connected");
    expect(incoming.every((h) => h === "Bearer upstream-private")).toBe(true);
    service.mcp.update(s.id, { on: false });
    expect((await fetch(local.url!, { headers: auth })).status).toBe(403);
    expect(service.mcp.codexServers().gorilla).toBeUndefined();
  } finally { await client.close(); }
});
it("keeps Figma native, never sends back errors containing upstream credentials", async () => {
  const direct = { type: "http", url: "https://mcp.figma.com/mcp" };
  const f = service.mcp.create({ name: "design", spec: direct });
  expect(service.mcp.codexServers().design).toEqual(direct);
  expect(() => service.mcp.check(f.id)).toThrow("Figma");
  expect(clientAuth("figma-desktop", spec())).toBe(true);
  expect(clientAuth("other", { type: "http", url: "https://figma.com.example.org" })).toBe(false);
  const s = service.mcp.create({ name: "bad", spec: { type: "http", url } });
  const result = await service.mcp.check(s.id);
  expect(result.status).toBe("needs-auth");
  expect(JSON.stringify(result)).not.toContain("upstream-private");
  expect(incoming[0]).toBe("");
});

it("stdio runs with private env in the selected workspace and is exposed as HTTP", async () => {
  const command = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const {method,params,id} = JSON.parse(line);
      if (id == null) return;
      const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "sample", version: "1" } }
        : method === "tools/list" ? { tools: [{ name: "path", inputSchema: {type: "object"} }] }
        : { content: [{ type:"text", text: JSON.stringify([process.cwd(),process.env.SAMPLE]) }] };
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    });
  `;
  const item = service.mcp.create({ name: "local", spec: { type: "stdio", command: process.execPath, args: ["-e", command], env: { SAMPLE: "test-value" } } });
  const workspace = service.commonWorkspace();
  const local = service.mcp.launch({ workspaceId: workspace.id }, false, "agy").explicit.local!;
  expect(local.type).toBe("http");
  expect(JSON.stringify(local)).not.toContain("test-value");
  const transport = new StreamableHTTPClientTransport(new URL(local.url!), { requestInit: { headers: local.headers } });
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.length).toBe(1);
    const r = await client.callTool({ name: "path" });
    expect(r.content).toEqual([{ type: "text", text: JSON.stringify([workspace.path, "test-value"]) }]);
    await transport.terminateSession();
    service.mcp.remove(item.id);
    expect((await fetch(local.url!, { headers: local.headers })).status).toBe(403);
  } finally { await client.close(); }
});

it("accepts a legacy SSE upstream, including credentials on GET and POST", async () => {
  remote.removeAllListeners("request");
  let send: ((v: unknown) => void) | undefined;
  let initialized = false;
  remote.on("request", async (req, res) => {
    if (req.headers.authorization !== "Bearer upstream-private") return void res.writeHead(403).end();
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write("event: endpoint\ndata: /message\n\n");
      send = (v) => res.write("event: message\ndata: " + JSON.stringify(v) + "\n\n");
    } else {
      let input = "";
      for await (const part of req) input += part;
      const { method, params, id } = JSON.parse(input);
      if (method === "notifications/initialized") {
        await delay(25);
        initialized = true;
      }
      if (method === "tools/list" && !initialized) return void res.writeHead(409).end();
      if (id !== undefined) send?.({ jsonrpc: "2.0", id, result: method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "sse", version: "1" } }
        : { tools: [] } });
      res.writeHead(202).end();
    }
  });
  const server = service.mcp.create({ name: "legacy", spec: { ...spec(), type: "sse" } });
  expect(service.mcp.codexServers().legacy?.type).toBe("http");
  expect(await service.mcp.check(server.id)).toMatchObject({ status: "connected", detail: "后台握手成功，共 0 个工具" });
});

it("uses the existing grant after Host adoption, isolates workspaces and clears project grants on opt-out", async () => {
  const id = service.mcp.create({ name: "art", spec: spec() }).id;
  const local = service.mcp.codexServers().art!;
  service.mcp.gateway.invalidate(id);
  expect(service.mcp.codexServers().art).toEqual(local);
  const draft = { workspaceId: service.commonWorkspace().id, mcp: { art: false } };
  expect(service.mcp.launch(draft, true).explicit.art).toBeUndefined();
  const one = service.mcp.gateway.route("external-demo", "dsh", { type: "stdio", command: "example" }, "alpha");
  const two = service.mcp.gateway.route("external-demo", "dsh", { type: "stdio", command: "example" }, "beta");
  expect(one.headers).not.toEqual(two.headers);
  service.mcp.setGlobal({ loadLocal: false });
  expect((await fetch(one.url!, { headers: one.headers })).status).toBe(403);
  expect((await fetch(two.url!, { headers: two.headers })).status).toBe(403);
});
