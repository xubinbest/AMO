import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("renders tables, nested lists, code with copy, and opens links outside the app", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "渲染检查",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[markdown]]" },
  });
  await page.getByTestId("task-card").first().click();

  const reply = page.getByTestId("msg-agent").last();
  await expect(reply.locator("table.md-table")).toBeVisible({ timeout: 30_000 });
  await expect(reply.locator("table.md-table th")).toHaveText(["表", "概率和"]);
  await expect(reply.locator("table.md-table tbody tr")).toHaveCount(2);
  await expect(reply.locator("ol.md-list > li")).toHaveCount(2);
  await expect(reply.locator("ol.md-list > li").first().locator("ul.md-list > li")).toHaveCount(2);
  // 2026-10-30: a blank line and an indented paragraph inside item 1 keep one list (it came out as 1, 1 before).
  await expect(reply.locator("ol.md-list > li").first().locator(".md-li-after")).toHaveText("改完先自己核一遍。");
  await expect(reply.locator("ol.md-list > li").nth(1)).toContainText("再跑一次");
  await expect(reply.locator(".md-code-head")).toContainText("csharp");
  await expect(reply.locator(".md-pre")).toHaveText("DropTable.Normalize(table);");

  // Every rendered block carries its range in the reply's markdown source.
  const ranges = await reply.locator("[data-src-start]").evaluateAll((els) => els.map((e) => [Number(e.getAttribute("data-src-start")), Number(e.getAttribute("data-src-end"))]));
  expect(ranges.length).toBeGreaterThanOrEqual(5);
  for (let i = 1; i < ranges.length; i++) expect(ranges[i]![0]).toBeGreaterThan(ranges[i - 1]![1]!);

  await reply.getByRole("button", { name: "复制" }).click();
  await expect(reply.getByRole("button", { name: "已复制" })).toBeVisible();
  expect(await app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied)).toEqual(["DropTable.Normalize(table);"]);

  // Test mode records the URL instead of opening the system browser.
  await reply.getByRole("link", { name: "掉落表规范" }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoOpenedUrls?: string[] }).__amoOpenedUrls ?? [])).toEqual(["https://example.com/drop-tables"]);
  await screenshot(app, "stage-2", "S2-01-markdown", page);
});

test("a bold Markdown link opens a relative HTML file with a Chinese name in the viewer", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const dir = studio.workspace("alpha");
  const name = "方寸山-功法与分阶段养成目标.html";
  const title = "查看《方寸山·功法与分阶段养成目标》交互版";
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", name), "<!doctype html><h1>分阶段养成目标</h1>");
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const text = ["已整理好目标设计表。", "", `**[${title}](./docs/${name})**`, "", "里面包含 7 个成长阶段、5 个玩家档次和 31 条目标设计。"].join("\n");
  await studio.api("POST", "/api/tasks", { title: "查看目标设计表", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text } });
  await page.getByTestId("task-card").first().click();

  const reply = page.getByTestId("msg-agent").last();
  await expect(reply.locator("strong")).toHaveText(title, { timeout: 30_000 });
  const link = reply.getByRole("link", { name: title });
  await expect(link).toHaveAttribute("data-path", join(dir, "docs", name));
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "markdown-bold-link", page);
  const opened = app.waitForEvent("window");
  await link.click();
  const viewer = await opened;
  await expect(viewer.getByTestId("viewer-rendered")).toHaveAttribute("data-kind", "html");
  await expect(viewer.frameLocator('[data-testid="viewer-html"]').getByRole("heading")).toHaveText("分阶段养成目标");
});

test("renders Chinese fractions and inline math in replies, preserving code and invalid TeX", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const tex = String.raw`每日购买体力=\frac{800\div(1+额外收益率)-600}{5}`;
  const text = ["计算公式为：", "", "\\[", tex, "\\]", "", "当 \\(r = 0\\) 时，结果为 40。", "", "示例 `\\(r = 0\\)`，价格 $10 到 $20。", "", "\\[\\frac{1}\\]"].join("\n");
  await studio.api("POST", "/api/tasks", { title: "公式排版", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text } });
  await page.getByTestId("task-card").first().click();

  const reply = page.getByTestId("msg-agent").last();
  const equation = reply.getByRole("math", { name: tex });
  await expect(equation.locator(".mfrac")).toBeVisible({ timeout: 30_000 });
  await expect(equation).toContainText("每日购买体力");
  await expect(equation).toContainText("额外收益率");
  await expect(equation).toContainText("÷");
  await expect(reply.locator(".katex")).toHaveCount(2);
  await expect(reply.locator(".md-code")).toHaveText("\\(r = 0\\)");
  await expect(reply).toContainText("价格 $10 到 $20");
  await expect(reply).toContainText("\\[\\frac{1}\\]");
  await page.evaluate(async () => {
    document.documentElement.dataset.theme = "dark";
    await document.fonts.ready;
  });
  await screenshot(app, "studio", "markdown-math", page);
  await page.getByRole("button", { name: "复制回复" }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied)).toEqual(["MOCK: " + text]);

  // On a narrow pane the formula should scroll internally with its left edge still reachable.
  await reply.evaluate((el) => { el.style.width = "220px"; });
  expect(await equation.evaluate((el) => el.scrollWidth > el.clientWidth && el.querySelector(".katex")!.getBoundingClientRect().left >= el.getBoundingClientRect().left)).toBe(true);
});

test("renders a Mermaid cycle, keeps its source available and falls back for incomplete syntax", async () => {
  studio = await launchStudio({ taskSidebar: false });
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const chart = `flowchart LR
    A[异兽入侵] --> B[获得御灵石]
    B --> C[召唤灵兽]
    C --> D[灵兽升级与吞噬]
    D --> E[战斗伤害提升]
    E --> F[异兽伤害排名提高]
    F --> G[获得更多御灵石]
    G --> C`;
  const invalid = "flowchart LR\nA --> B[";
  const text = ["灵兽自身也形成了一个完整的自增强循环。", "", "```mermaid", chart, "```", "", "```mermaid", invalid, "```"].join("\n");
  await studio.api("POST", "/api/tasks", { title: "灵兽养成循环", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text } });
  await page.getByTestId("task-card").first().click();
  const reply = page.getByTestId("msg-agent").last();
  const block = reply.locator(".md-codeblock").first();
  const image = block.getByRole("img", { name: "Mermaid 图表" });
  await expect(image).toBeVisible({ timeout: 30_000 });
  await image.evaluate((el: HTMLImageElement) => el.decode());
  const svg = decodeURIComponent((await image.getAttribute("src"))!);
  expect(svg).toContain("召唤灵兽");
  expect(svg).toContain("获得更多御灵石");
  expect(svg).toContain('data-id="L_G_C_0"');
  await expect(reply.locator(".md-pre")).toHaveText(invalid);
  await reply.evaluate((el) => { el.style.width = "836px"; });
  await screenshot(app, "studio", "markdown-mermaid-light", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "markdown-mermaid", page);
  expect(await block.locator(".md-diagram").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await block.getByRole("button", { name: "复制" }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied)).toEqual([chart]);
  await block.getByRole("button", { name: "查看源码" }).click();
  await expect(block.locator(".md-pre")).toHaveText(chart);
  await block.getByRole("button", { name: "查看图表" }).click();
  await expect(image).toBeVisible();
  await reply.evaluate((el) => { el.style.width = "240px"; });
  expect(await block.locator(".md-diagram").evaluate((el) => el.scrollWidth > el.clientWidth && el.querySelector("img")!.getBoundingClientRect().left >= el.getBoundingClientRect().left)).toBe(true);
});

test("Ctrl+F finds text in the conversation", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "查找检查",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[markdown]]" },
  });
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("msg-agent").last().locator("table.md-table")).toBeVisible({ timeout: 30_000 });

  await page.keyboard.press("Control+f");
  const bar = page.getByTestId("find-bar");
  await expect(bar).toBeVisible();
  await expect(page.getByTestId("find-input")).toBeFocused();
  await page.getByTestId("find-input").fill("droptable");
  await expect(page.getByTestId("find-count")).toHaveText(/^第 1 \/ 共 \d+ 个$/);
  const total = Number((await page.getByTestId("find-count").textContent())!.match(/共 (\d+)/)![1]);
  expect(total).toBeGreaterThanOrEqual(1);
  await page.getByTestId("find-case").click();
  await expect(page.getByTestId("find-count")).toHaveText("无结果");
  await page.getByTestId("find-input").fill("DropTable");
  await expect(page.getByTestId("find-count")).toHaveText(`第 1 / 共 ${total} 个`);
  await screenshot(app, "stage-18", "S18-session-find", page);
  await page.getByTestId("find-input").press("Escape");
  await expect(bar).toHaveCount(0);
});
