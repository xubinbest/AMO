import { readdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { StudioMcpServer, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Mac 系统权限仅检查选中的服务和目录，刷新后清除旧结果", async () => {
  test.skip(process.platform !== "darwin");
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const folder = studio.workspace("Design");
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });
    const before = readdirSync(folder);
    const server = await studio.api<StudioMcpServer>("POST", "/api/mcp/servers", { name: "design", spec: { type: "http", url: studio.mock!.baseUrl + "/mcp?token=private-value" } });
    await page.getByRole("button", { name: "设置" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.getByRole("tab", { name: "系统权限" }).click();
    const network = dialog.getByRole("region", { name: "本地网络" });
    const files = dialog.getByRole("region", { name: "文件和文件夹" });
    await expect(network.getByLabel("MCP 服务")).toHaveValue(server.id);
    await expect(dialog).not.toContainText("private-value");
    await expect(network.getByRole("status")).toHaveCount(0);
    await network.getByRole("button", { name: "检测连接" }).click();
    await expect(network.getByRole("status")).toContainText("端口可连接");
    await files.getByLabel("项目目录").selectOption(project.id);
    await files.getByRole("button", { name: "检测目录" }).click();
    await expect(files.getByRole("status")).toContainText("写权限检查通过");
    expect(readdirSync(folder)).toEqual(before);
    await screenshot(app, "studio", "mac-system-access", page);
    await files.getByLabel("项目目录").selectOption(await files.locator("option").filter({ hasText: "公共目录" }).getAttribute("value") as string);
    await expect(files.getByRole("status")).toHaveCount(0);
    await studio.api("DELETE", "/api/mcp/servers/" + server.id);
    await network.getByRole("button", { name: "重新检测" }).click();
    await expect(network.getByRole("status")).toContainText("无法确认检测对象");
    await dialog.getByRole("button", { name: "刷新列表" }).click();
    await network.getByRole("button", { name: "前往 MCP 设置" }).click();
    await expect(dialog.getByRole("tab", { name: "MCP" })).toHaveAttribute("aria-selected", "true");
  } finally {
    await studio.close();
  }
});
