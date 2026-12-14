import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { listenInStudioRange } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";

test("MCP 网关按真实握手显示结果，Figma 不走网关", async () => {
  const studio = await launchStudio();
  const remote = createServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    if (req.url === "/auth") return void res.writeHead(401).end("private-error");
    let data = "";
    for await (const chunk of req) data += chunk;
    const { id, method, params } = JSON.parse(data);
    if (id === undefined) return void res.writeHead(202).end();
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : { tools: [{ name: "preview", inputSchema: { type: "object" } }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  try {
    const origin = "http://127.0.0.1:" + await listenInStudioRange(remote);
    for (const [name, url] of [["gorilla", origin + "/mcp"], ["figma", "https://mcp.figma.com/mcp"], ["design", origin + "/auth"]]) {
      await studio.api("POST", "/api/mcp/servers", { name, spec: { type: "http", url } });
    }
    const { page, app } = studio;
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "MCP" }).click();
    await expect(dialog.getByTestId("mcp-gateway-figma")).toHaveCount(0);
    await expect(dialog.getByText(/Figma 直连/)).toBeVisible();
    const managed = dialog.getByTestId("mcp-gateway-gorilla");
    await managed.getByRole("button", { name: "检测握手" }).click();
    await expect(managed.getByRole("status")).toContainText("共 1 个工具");
    const auth = dialog.getByTestId("mcp-gateway-design");
    await auth.getByRole("button", { name: "检测握手" }).click();
    await expect(auth.getByRole("button", { name: "浏览器授权" })).toBeVisible();
    await expect(dialog).not.toContainText("private-error");
    await screenshot(app, "studio", "mcp-gateway", page);
  } finally {
    remote.closeAllConnections();
    remote.close();
    await studio.close();
  }
});
