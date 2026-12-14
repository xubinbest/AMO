import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { listenInStudioRange } from "@amo-studio/testkit";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { McpOAuth } from "./oauth.js";

it("OAuth uses one-time PKCE state, persists in the vault, binds to the target and serializes renewal", async () => {
  let challenge = "", refreshes = 0;
  const server = createServer(async (req, res) => {
    const reply = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    const origin = "http://" + req.headers.host;
    if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
      reply({ resource: origin + "/mcp", authorization_servers: [origin] });
    } else if (req.url === "/.well-known/oauth-authorization-server") {
      reply({ issuer: origin, authorization_endpoint: origin + "/authorize", registration_endpoint: origin + "/register", token_endpoint: origin + "/token", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
    } else if (req.url === "/register") {
      let data = "";
      for await (const chunk of req) data += chunk;
      reply({ ...JSON.parse(data), client_id: "test" });
    } else if (req.url === "/token") {
      let data = "";
      for await (const chunk of req) data += chunk;
      const form = new URLSearchParams(data);
      if (form.get("refresh_token") === "refresh") {
        refreshes++;
        reply({ access_token: "refreshed", refresh_token: "next", token_type: "bearer" });
      } else if (form.get("code") === "valid" && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === challenge) {
        reply({ access_token: "access", refresh_token: "refresh", token_type: "bearer" });
      } else res.writeHead(400).end();
    } else res.writeHead(404).end();
  });
  const origin = "http://127.0.0.1:" + await listenInStudioRange(server);
  const endpoint = origin + "/mcp";
  const vault = new StaticCredentialReader({});
  const store = new McpOAuth(() => vault, () => origin);
  try {
    const url = new URL((await store.begin("design", endpoint)).url);
    challenge = url.searchParams.get("code_challenge")!;
    expect(challenge.length).toBeGreaterThan(20);
    expect(url.searchParams.get("redirect_uri")).toBe(origin + "/mcp/oauth/callback");
    const query = new URLSearchParams({ state: url.searchParams.get("state")!, code: "valid" });
    expect(await store.finish(new URLSearchParams("state=wrong&code=valid"))).toBeUndefined();
    expect(await store.finish(query)).toBe("design");
    expect(await store.finish(query)).toBeUndefined();
    expect(store.token("design", endpoint + "/other")).toBeUndefined();
    const next = new McpOAuth(() => vault, () => origin);
    expect(next.token("design", endpoint)).toBe("access");
    await Promise.all([next.refresh("design", endpoint, "access"), next.refresh("design", endpoint, "access")]);
    expect(next.token("design", endpoint)).toBe("refreshed");
    expect(refreshes).toBe(1);
    const retry = new URL((await next.begin("design", endpoint)).url);
    expect(await next.finish(new URLSearchParams({ state: retry.searchParams.get("state")!, error: "access_denied" }))).toBeUndefined();
    expect(next.token("design", endpoint)).toBe("refreshed");
    next.clear("design");
    expect(next.token("design", endpoint)).toBeUndefined();
  } finally { server.closeAllConnections(); server.close(); }
});
