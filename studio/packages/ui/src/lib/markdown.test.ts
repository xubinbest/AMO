import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, parseBlocks, renderInline, type Block } from "./markdown.js";

const kinds = (blocks: Block[]) => blocks.map((b) => b.kind);
/** The source slice a block covers must be exactly its markdown, so annotations can anchor to it. */
const slice = (src: string, b: Block) => src.slice(b.start, b.end);

describe("renderInline", () => {
  it("keeps the link inside emphasis, and leaves Markdown examples in code alone", () => {
    const html = renderToStaticMarkup(renderInline("**请看 [目标](./docs/目标.html)** 和 *[说明](https://example.com)*，`[原文](./a.md)`"));
    expect(html).toMatch(/<strong>请看 <a [^>]*>目标<\/a><\/strong>/);
    expect(html).toMatch(/<em><a [^>]*href="https:\/\/example.com"[^>]*>说明<\/a><\/em>/);
    expect(html).toContain('<code class="md-code">[原文](./a.md)</code>');
  });

  it("formats the link label without adding another link or file preview inside it", () => {
    const targets: string[] = [];
    const html = renderToStaticMarkup(renderInline("[**说明** `file.png` https://example.com](./guide.md)", (_, target) => {
      targets.push(target);
      return null;
    }));
    expect(html).toContain('<strong>说明</strong> <code class="md-code">file.png</code> https://example.com</a>');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(targets).toEqual(["./guide.md"]);
  });
});

describe("visualization previews", () => {
  it("only mounts a visualization for a completed reply, leaving ordinary Markdown inert", () => {
    const source = '\ue200visualize\ue202{"path":"/five-elements.html"}\ue201';
    const render = (visualization?: "pending" | typeof chart) => renderToStaticMarkup(createElement(Markdown, { source, visualization }));
    function chart({ path }: { path: string }) {
      return createElement("span", null, path);
    }
    expect(render()).toContain("visualize");
    expect(render("pending")).toContain("正在生成交互图");
    expect(render("pending")).not.toContain("five-elements.html");
    expect(render(chart)).toContain("<span>/five-elements.html</span>");
  });
});

describe("parseBlocks", () => {
  it("recognizes standalone Codex visualizations across platforms without changing examples or annotation offsets", () => {
    const path = "/Volumes/Data/五行 图/five-elements.html";
    const windows = "D:\\AMO\\相生相克.html";
    const marker = "\ue200visualize\ue202" + JSON.stringify({ path }) + "\ue201";
    const wide = "\ue200visualize\ue202" + JSON.stringify({ mode: "wide", path: windows }) + "\ue201";
    const lines = ["图示", marker, wide, "说明", "```", marker, "```", "`" + marker + "`"];
    const blocks = parseBlocks(lines.join("\r\n"));
    expect(kinds(blocks)).toEqual(["paragraph", "visualize", "visualize", "paragraph", "code", "paragraph"]);
    expect(blocks[1]).toMatchObject({ reference: { path, wide: false } });
    expect(blocks[2]).toMatchObject({ reference: { path: windows, wide: true } });
    expect(blocks[4]).toMatchObject({ text: marker });
    expect(blocks.map((b) => slice(lines.join("\n"), b))).toEqual(["图示", marker, wide, "说明", lines.slice(4, 7).join("\n"), lines[7]]);
  });

  it("never loads a partial marker, invalid JSON, non-HTML file, URL or network share as a visualization", () => {
    const prefix = "\ue200visualize\ue202";
    const invalid = [prefix + '{"path":"/a.html"}', prefix + "bad\ue201", prefix + "null\ue201"];
    for (const path of ["https://example.invalid/a.html", "//server/a.html", "\\\\server\\a.html", "/a\x00b.html", "relative.html", "/a.html.exe", "/a.txt", 42]) {
      invalid.push(prefix + JSON.stringify({ path }) + "\ue201");
    }
    for (const line of invalid) expect(parseBlocks(line)).toMatchObject([{ kind: "visualize", reference: null }]);
  });

  it("splits fenced code, headings, lists, quotes and paragraphs with source ranges", () => {
    const src = ["# 标题", "", "第一段", "继续", "", "- a", "- b", "", "> 引用", "> 第二行", "", "```ts", "const x = 1;", "```", "尾段"].join("\n");
    const blocks = parseBlocks(src);
    expect(kinds(blocks)).toEqual(["heading", "paragraph", "list", "quote", "code", "paragraph"]);
    expect(blocks.map((b) => slice(src, b))).toEqual(["# 标题", "第一段\n继续", "- a\n- b", "> 引用\n> 第二行", "```ts\nconst x = 1;\n```", "尾段"]);
    expect(blocks[3]).toMatchObject({ kind: "quote", text: "引用\n第二行" });
    expect(blocks[4]).toMatchObject({ kind: "code", lang: "ts", text: "const x = 1;" });
  });

  it("nests indented list items", () => {
    const blocks = parseBlocks(["1. 准备", "   - 读配置", "   - 读表", "2. 执行", "- 另一个列表"].join("\n"));
    expect(blocks).toHaveLength(1);
    const list = (blocks[0] as Extract<Block, { kind: "list" }>).list;
    expect(list.ordered).toBe(true);
    expect(list.items.map((i) => i.text)).toEqual(["准备", "执行", "另一个列表"]);
    expect(list.items[0]!.children).toEqual({ ordered: false, items: [{ text: "读配置", children: null }, { text: "读表", children: null }] });
  });

  it("keeps one list across blank lines, sub-lists and indented paragraphs (2026-10-30: it showed 1, 1, 1 2)", () => {
    const src = ["## 先定", "", "1. **目录**。两种做法：", "   - **A 原地**", "   - **B 复制**", "", "   我倾向于 A。", "", "2. **显示**。", "   - 第一阶段", "", "3. **渠道**。", "", "4. **批量**。", "", "## 想请你定的", "", "- 第 1 点"].join("\n");
    const blocks = parseBlocks(src);
    expect(kinds(blocks)).toEqual(["heading", "list", "heading", "list"]);
    const list = (blocks[1] as Extract<Block, { kind: "list" }>).list;
    expect(list.items.map((i) => i.text)).toEqual(["**目录**。两种做法：", "**显示**。", "**渠道**。", "**批量**。"]);
    expect(list.items[0]!.children!.items.map((i) => i.text)).toEqual(["**A 原地**", "**B 复制**"]);
    expect(list.items[0]!.after).toEqual(["我倾向于 A。"]);
    expect(src.slice(blocks[1]!.start, blocks[1]!.end).endsWith("4. **批量**。")).toBe(true);
    // A paragraph before any sub-list stays with the item's text; a list after a plain paragraph is a new one.
    const [one] = parseBlocks("1. 第一\n\n   接着说\n2. 第二");
    expect((one as Extract<Block, { kind: "list" }>).list.items.map((i) => i.text)).toEqual(["第一\n\n接着说", "第二"]);
    expect(kinds(parseBlocks("- a\n\n段落\n\n- b"))).toEqual(["list", "paragraph", "list"]);
    expect(kinds(parseBlocks("1. a\n\n- b"))).toEqual(["list", "list"]);
  });

  it("an ordered list that starts later keeps its number", () => {
    expect((parseBlocks("3. 第三\n4. 第四")[0] as Extract<Block, { kind: "list" }>).list.start).toBe(3);
    expect((parseBlocks("1. 第一")[0] as Extract<Block, { kind: "list" }>).list.start).toBeUndefined();
  });

  it("parses pipe tables and pads short rows", () => {
    const src = ["| 表 | 概率和 |", "| --- | ---: |", "| Boss_Lv20 | 0.97 |", "| Chest_Rare |"].join("\n");
    const [table] = parseBlocks(src);
    expect(table).toMatchObject({ kind: "table", header: ["表", "概率和"], rows: [["Boss_Lv20", "0.97"], ["Chest_Rare", ""]] });
    expect(slice(src, table!)).toBe(src);
  });

  it("does not treat a lone pipe line as a table", () => {
    expect(kinds(parseBlocks("a | b\nnext line"))).toEqual(["paragraph"]);
  });

  it("keeps an unterminated fence as code (streaming replies)", () => {
    expect(parseBlocks("```\npartial")).toMatchObject([{ kind: "code", lang: "", text: "partial" }]);
  });

  it("waits for the closing Mermaid fence and preserves the source range for annotations", () => {
    const text = "flowchart LR\nA --> B\nB --> A";
    const partial = "```Mermaid\n" + text;
    expect(parseBlocks(partial)).toMatchObject([{ kind: "code", lang: "Mermaid", text, closed: false }]);
    const full = partial + "\n```";
    const src = "循环\n" + full + "\n下一段";
    const blocks = parseBlocks(src);
    expect(blocks[1]).toMatchObject({ kind: "code", lang: "Mermaid", text, closed: true });
    expect(slice(src, blocks[1]!)).toBe(full);
  });

  it("keeps display formulas together across Markdown-like operators, with their source ranges", () => {
    const math = ["\\[", "每日购买体力=\\frac{800\\div(1+额外收益率)", "- 600}{5}", "\\]"].join("\n");
    const src = ["计算公式为：", math, "$$a * b * c$$", "结尾"].join("\n");
    const blocks = parseBlocks(src.replaceAll("\n", "\r\n"));
    expect(kinds(blocks)).toEqual(["paragraph", "math", "math", "paragraph"]);
    expect(blocks.map((b) => slice(src, b))).toEqual(["计算公式为：", math, "$$a * b * c$$", "结尾"]);
    expect(blocks[1]).toMatchObject({ text: math });
  });

  it("leaves unfinished formulas and fenced examples alone", () => {
    const src = ["\\[", "x +", "```tex", "\\[x\\]", "$$y$$", "```", "\\[z\\]"].join("\n");
    expect(parseBlocks(src)).toMatchObject([
      { kind: "paragraph", text: "\\[\nx +" },
      { kind: "code", text: "\\[x\\]\n$$y$$" },
      { kind: "math", text: "\\[z\\]" },
    ]);
    expect(kinds(parseBlocks("$$\nx\n\n# 标题"))).toEqual(["paragraph", "heading"]);
  });

  it("treats html as plain text", () => {
    expect(parseBlocks("<script>alert(1)</script>")).toMatchObject([{ kind: "paragraph", text: "<script>alert(1)</script>" }]);
  });

  it("reports ranges against the LF-normalised text", () => {
    const blocks = parseBlocks("a\r\n\r\nb");
    expect(blocks.map((b) => [b.start, b.end])).toEqual([
      [0, 1],
      [3, 4],
    ]);
  });
});
