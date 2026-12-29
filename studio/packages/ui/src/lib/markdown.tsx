import { createContext, Fragment, lazy, memo, Suspense, useContext, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { copyText } from "../host/client.js";
import { languageForFence } from "./highlight.js";
import { CodeTokens } from "./CodeTokens.js";
import { useWorkerHighlight } from "./useWorkerHighlight.js";
import { requestDiagram, type Diagram } from "./mermaid-client.js";

// Safe markdown for agent replies: fenced code, headings, nested lists, tables, quotes, paragraphs, and inline
// code / bold / italic / links / math. No raw HTML. Every block carries its
// [start, end) range in the source so annotations can anchor to it (stage 2).

export interface ListItem {
  text: string;
  children: ListNode | null;
  /** Indented paragraphs that came after its child list (shown below it). */
  after?: string[];
}
export interface ListNode {
  ordered: boolean;
  items: ListItem[];
  /** An ordered list's first number when it is not 1. */
  start?: number;
}

/** A list's lines: its items, and paragraphs indented under an item after a blank line. */
type ListLine = { indent: number; ordered: boolean; num: number; text: string; para?: true };

export type Block = { start: number; end: number } & (
  | { kind: "code"; lang: string; text: string; closed: boolean }
  | { kind: "visualize"; text: string; reference: VisualizationReference | null }
  | { kind: "math"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; list: ListNode }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "quote"; text: string }
  | { kind: "paragraph"; text: string }
);

const LIST_ITEM = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export interface VisualizationReference {
  path: string;
  wide: boolean;
}

// Codex emits a JSON file reference on its own line. The path is literal (not a URL), on the executor's OS.
function visualizationReference(json: string): VisualizationReference | null {
  try {
    const { path, mode } = JSON.parse(json);
    if (typeof path !== "string" || path.length > 2000 || /[\x00-\x1f]/.test(path)) return null;
    if (!/^(?:\/(?![\\/])|[a-z]:[\\/]).+\.html?$/i.test(path)) return null;
    return { path, wide: mode === "wide" };
  } catch {
    return null;
  }
}

/** A standalone formula can contain lines like "- 600" or "> 0" that would otherwise start Markdown blocks.
 * Don't consume subsequent code samples or a new formula while the closing delimiter is still missing. */
function displayMathEnd(lines: string[], first: number): number {
  const start = lines[first]!.trimStart();
  const close = start.startsWith("\\[") ? "\\]" : start.startsWith("$$") ? "$$" : null;
  if (!close) return -1;
  for (let i = first; i < lines.length; i++) {
    const line = i === first ? start.slice(2) : lines[i]!.trimStart();
    if (i !== first && (line.startsWith("```") || line.startsWith("\\["))) return -1;
    const at = line.indexOf(close);
    if (at >= 0) return line.slice(at + 2).trim() ? -1 : i;
  }
  return -1;
}

function splitRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  return body.split("|").map((c) => c.trim());
}

/** Builds nested lists from indented item lines (2+ spaces of extra indent opens a child list). */
function newList(l: ListLine): ListNode {
  return { ordered: l.ordered, items: [], ...(l.ordered && l.num !== 1 ? { start: l.num } : {}) };
}

function buildList(lines: ListLine[]): ListNode {
  const root = newList(lines[0]!);
  const stack: Array<{ node: ListNode; indent: number }> = [{ node: root, indent: lines[0]!.indent }];
  for (const l of lines) {
    if (l.para) {
      // The item it is indented under: the deepest one whose own marker sits left of it.
      while (stack.length > 1 && l.indent <= stack.at(-1)!.indent) stack.pop();
      const owner = stack.at(-1)!.node.items.at(-1);
      if (!owner) continue;
      if (owner.children) (owner.after ??= []).push(l.text);
      else owner.text += `\n\n${l.text}`;
      continue;
    }
    while (stack.length > 1 && l.indent < stack.at(-1)!.indent) stack.pop();
    let top = stack.at(-1)!;
    if (l.indent >= top.indent + 2 && top.node.items.length) {
      const parent = top.node.items.at(-1)!;
      parent.children ??= newList(l);
      stack.push({ node: parent.children, indent: l.indent });
      top = stack.at(-1)!;
    }
    top.node.items.push({ text: l.text, children: null });
  }
  return root;
}

export function parseBlocks(source: string): Block[] {
  const src = source.replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  const offsets: number[] = [];
  let pos = 0;
  for (const line of lines) {
    offsets.push(pos);
    pos += line.length + 1;
  }
  const lineEnd = (i: number) => Math.min(src.length, offsets[i]! + lines[i]!.length);

  const blocks: Block[] = [];
  let para: number[] = [];
  const flush = () => {
    if (!para.length) return;
    blocks.push({ kind: "paragraph", text: para.map((i) => lines[i]).join("\n"), start: offsets[para[0]!]!, end: lineEnd(para.at(-1)!) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const first = i;
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) body.push(lines[i++]!);
      const last = Math.min(i, lines.length - 1);
      blocks.push({ kind: "code", lang: fence[1] ?? "", text: body.join("\n"), closed: i < lines.length, start: offsets[first]!, end: lineEnd(last) });
      continue;
    }
    const visual = /^\s*\ue200visualize\ue202([^\ue201]*)(\ue201\s*)?$/.exec(line);
    if (visual) {
      flush();
      blocks.push({ kind: "visualize", text: line, reference: visual[2] ? visualizationReference(visual[1]!) : null, start: offsets[i]!, end: lineEnd(i) });
      continue;
    }
    const mathEnd = displayMathEnd(lines, i);
    if (mathEnd >= 0) {
      flush();
      const start = offsets[i]!, end = lineEnd(mathEnd);
      blocks.push({ kind: "math", text: src.slice(start, end).trim(), start, end });
      i = mathEnd;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]!, start: offsets[i]!, end: lineEnd(i) });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      flush();
      const first = i;
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(splitRow(lines[i++]!));
      i--;
      blocks.push({ kind: "table", header, rows: rows.map((r) => header.map((_, c) => r[c] ?? "")), start: offsets[first]!, end: lineEnd(i) });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      flush();
      const first = i;
      const items: ListLine[] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]!);
        if (m) {
          items.push({ indent: m[1]!.length, ordered: !!m[3], num: m[3] ? Number(m[3]) : 0, text: m[4]! });
          i++;
        } else if (items.length && /^\s{2,}\S/.test(lines[i]!)) {
          // Lazy continuation line of the previous item (or paragraph).
          items.at(-1)!.text += `\n${lines[i]!.trim()}`;
          i++;
        } else if (!lines[i]!.trim()) {
          // Blank lines inside a list (2026-10-30: 「1.」 with a sub-list and an indented paragraph, then 「2.」, came out
          // as three lists each numbered from 1): the list goes on when the next line is an item of it (or deeper), or
          // a paragraph indented under an item; anything else ends it, the blank lines after it.
          let j = i;
          while (j < lines.length && !lines[j]!.trim()) j++;
          const next = j < lines.length ? lines[j]! : "";
          const n = LIST_ITEM.exec(next);
          if (n ? n[1]!.length > items[0]!.indent || !!n[3] === items[0]!.ordered : /^\s{2,}\S/.test(next) && !/^\s*```/.test(next)) {
            i = j;
            if (!n) items.push({ indent: /^\s*/.exec(next)![0].length, ordered: false, num: 0, text: lines[i++]!.trim(), para: true });
          } else break;
        } else break;
      }
      i--;
      while (i > first && !lines[i]!.trim()) i--;
      blocks.push({ kind: "list", list: buildList(items), start: offsets[first]!, end: lineEnd(i) });
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const last = blocks.at(-1);
      if (last?.kind === "quote" && last.end === offsets[i]! - 1) {
        last.text += `\n${quote[1]}`;
        last.end = lineEnd(i);
      } else blocks.push({ kind: "quote", text: quote[1]!, start: offsets[i]!, end: lineEnd(i) });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    para.push(i);
  }
  flush();
  return blocks;
}

// Match math in the same pass as code so whichever opens first owns its contents. A single $ is common in prices and shell examples.
const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(!\[[^\]]*\]\([^)\s]+\))|(\[[^\]]+\]\([^)\s]+\))|(?<!\\)(\\\([^\n]*?\\\)|\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

// Keep KaTeX and its fonts out of the initial load for conversations without math.
const MathFormula = lazy(() => import("./MathFormula.js"));

function formula(source: string, key?: number) {
  if (!source.slice(2, -2).trim()) return source;
  return (
    <Suspense key={key} fallback={source}>
      <MathFormula source={source} />
    </Suspense>
  );
}

/**
 * Where an image of the Markdown loads from (2026-10-29: the viewer gives one, for pictures beside the file — a remote
 * task's fetched from its computer); null shows it as a link. Conversations handle their own files with a per-reply preview renderer.
 */
export const MarkdownImages = createContext<((src: string) => string | null) | null>(null);

function InlineImage({ alt, src }: { alt: string; src: string }) {
  const resolve = useContext(MarkdownImages);
  const url = resolve?.(src) ?? null;
  const [broken, setBroken] = useState(false);
  if (!url || broken)
    return (
      <>
        {"!"}
        <ExternalLink href={src}>{alt || src}</ExternalLink>
      </>
    );
  // data-src: the address as written, for the viewer's 看大图 (2026-11-06) to know which file it is.
  return <img className="md-img" src={url} alt={alt} title={alt || src} onError={() => setBroken(true)} data-src={src} data-testid="md-image" />;
}

/**
 * Turns inline code and links to local paths into file links where the page provides one (the conversation, stage
 * 12): `target` is the code or the link's destination, `fallback` what shows when it names no file.
 */
export const MarkdownFileLinks = createContext<ComponentType<{ kind: "code" | "link"; target: string; children: ReactNode; fallback: ReactNode }> | null>(null);

function InlineCode({ text }: { text: string }) {
  const FileLink = useContext(MarkdownFileLinks);
  const code = <code className="md-code">{text}</code>;
  return FileLink ? (
    <FileLink kind="code" target={text} fallback={code}>
      {code}
    </FileLink>
  ) : (
    code
  );
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const safe = /^https?:\/\//i.test(href);
  const FileLink = useContext(MarkdownFileLinks);
  const link = (
    <a
      href={safe ? href : undefined}
      className="md-link"
      title={href}
      onClick={(e) => {
        e.preventDefault();
        if (safe) void window.amo?.openExternal?.(href);
      }}
    >
      {children}
    </a>
  );
  return FileLink && !safe ? (
    <FileLink kind="link" target={href} fallback={link}>
      {children}
    </FileLink>
  ) : (
    link
  );
}

/** Optional previews in replies. Keep ordinary file links and their source text intact, even in a list. */
export type PreviewReference = (kind: "code" | "link" | "image", target: string, alt: string, fallback: ReactNode) => ReactNode;

export function renderInline(text: string, preview?: PreviewReference): ReactNode[] {
  const pictures: ReactNode[] = [];
  const out = inlineNodes(text, pictures, preview);
  return pictures.length ? out.concat(pictures) : out;
}

// Emphasis can wrap a link or be part of its label. Keep previews after the whole line and never nest links.
function inlineNodes(text: string, pictures: ReactNode[], preview?: PreviewReference, inLink = false): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const token = m[0];
    if (m[1]) {
      const code = token.slice(1, -1);
      out.push(inLink ? <code key={key++} className="md-code">{code}</code> : <InlineCode key={key++} text={code} />);
      if (preview && !inLink) pictures.push(preview("code", code, "", null));
    } else if (m[2] || m[3]) {
      const Tag = m[2] ? "strong" : "em";
      const n = m[2] ? 2 : 1;
      out.push(<Tag key={key++}>{inlineNodes(token.slice(n, -n), pictures, preview, inLink)}</Tag>);
    } else if (m[6]) out.push(formula(token, key++));
    else if (inLink) out.push(token);
    else if (m[4]) {
      const image = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(token)!;
      const alt = image[1]!, src = image[2]!;
      if (preview) {
        const link = <ExternalLink href={src}>{alt || src}</ExternalLink>;
        out.push(<Fragment key={key++}>{preview("image", src, alt, link)}</Fragment>);
      } else out.push(<InlineImage key={key++} alt={alt} src={src} />);
    } else if (m[5]) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)!;
      if (preview) pictures.push(preview("link", link[2]!, link[1]!, null));
      out.push(
        <ExternalLink key={key++} href={link[2]!}>
          {inlineNodes(link[1]!, pictures, undefined, true)}
        </ExternalLink>,
      );
    } else {
      out.push(
        <ExternalLink key={key++} href={token}>
          {token}
        </ExternalLink>,
      );
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function renderList(list: ListNode, inline: (text: string) => ReactNode[]) {
  const Tag = list.ordered ? "ol" : "ul";
  return (
    <Tag className="md-list" {...(list.start !== undefined ? { start: list.start } : {})}>
      {list.items.map((it, j) => (
        <li key={j}>
          <span className="md-li-text">{inline(it.text)}</span>
          {it.children && renderList(it.children, inline)}
          {it.after?.map((p, k) => (
            <span key={k} className="md-li-text md-li-after">
              {inline(p)}
            </span>
          ))}
        </li>
      ))}
    </Tag>
  );
}

function CodeFrame({ lang, text, action, children }: { lang: string; text: string; action?: ReactNode; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-codeblock">
      <div className="md-code-head">
        <span>{lang || "代码"}</span>
        {action}
        <button
          type="button"
          className="md-copy"
          title={action ? "复制源码" : undefined}
          onClick={() => {
            void copyText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      {children}
    </div>
  );
}

const CodeBlock = memo(function CodeBlock({ lang, text }: { lang: string; text: string }) {
  // Syntax colours (stage 12), from the highlight worker once the text rests (2026-10-20: on the window's thread, and
  // again on every streamed token); plain until then, or when too long.
  const lines = useWorkerHighlight(text, languageForFence(lang));
  return (
    <CodeFrame lang={lang} text={text}>
      <pre className="md-pre" data-lang={lines ? (languageForFence(lang) ?? undefined) : undefined}>
        {lines
          ? text.replace(/\r\n?/g, "\n").split("\n").map((line, i, all) => (
              <Fragment key={i}>
                <CodeTokens tokens={lines[i]} text={line} />
                {i < all.length - 1 ? "\n" : null}
              </Fragment>
            ))
          : text}
      </pre>
    </CodeFrame>
  );
});

const MermaidBlock = memo(function MermaidBlock({ text }: { text: string }) {
  const [diagram, setDiagram] = useState<Diagram | null>(null);
  const [source, setSource] = useState(false);
  useEffect(() => requestDiagram(text, setDiagram), [text]);
  const toggle = diagram && (
    <button type="button" className="md-copy" onClick={() => setSource(!source)}>{source ? "查看图表" : "查看源码"}</button>
  );
  return (
    <CodeFrame lang="mermaid" text={text} action={toggle}>
      {diagram && !source ? (
        <div className="md-diagram">
          <img src={diagram.src} alt="Mermaid 图表" width={diagram.width} style={{ minWidth: diagram.width * 0.85 }} onError={() => setDiagram(null)} />
        </div>
      ) : <pre className="md-pre">{text}</pre>}
    </CodeFrame>
  );
});

/** Ranges in the source to mark as annotated (blocks overlapping any of them get `md-annotated`). */
export type Highlight = { start: number; end: number };

interface MarkdownProps {
  source: string;
  highlights?: readonly Highlight[];
  previews?: () => PreviewReference;
  /** Only agent replies opt into loading a visualization. Documents and examples stay inert. */
  visualization?: ComponentType<VisualizationReference> | "pending";
}

const NO_HIGHLIGHTS: readonly Highlight[] = [];
const sameHighlights = (a: readonly Highlight[], b: readonly Highlight[]) => a.length === b.length && a.every((h, i) => h.start === b[i]!.start && h.end === b[i]!.end);

/**
 * A reply as Markdown. Drawn again only when its source or its marked ranges change, and parsed once a source
 * (2026-10-20: every reply was parsed again on every key typed in the composer and every streamed token).
 */
export const Markdown = memo(
  function Markdown({ source, highlights = NO_HIGHLIGHTS, previews, visualization }: MarkdownProps) {
    const blocks = useMemo(() => parseBlocks(source), [source]);
    return <MarkdownBlocks blocks={blocks} highlights={highlights} previews={previews} visualization={visualization} />;
  },
  (a, b) => a.source === b.source && a.previews === b.previews && a.visualization === b.visualization && sameHighlights(a.highlights ?? NO_HIGHLIGHTS, b.highlights ?? NO_HIGHLIGHTS),
);

function MarkdownBlocks({ blocks, highlights, previews, visualization: Visualization }: Omit<MarkdownProps, "source"> & { blocks: readonly Block[]; highlights: readonly Highlight[] }) {
  // One pass in source order, with a fresh set of pictures every render (including Strict Mode).
  const preview = previews?.();
  const inline = (text: string) => renderInline(text, preview);
  return (
    <div className="md">
      {blocks.map((b) => {
        const marked = highlights.some((h) => h.start < b.end && h.end > b.start);
        const range = { "data-src-start": b.start, "data-src-end": b.end, ...(marked ? { "data-annotated": "" } : {}) };
        const key = `${b.start}-${b.kind}`;
        switch (b.kind) {
          case "visualize":
            return (
              <div key={key} {...range} className="md-block">
                {!Visualization ? b.text : Visualization === "pending" ? "正在生成交互图…" : b.reference ? <Visualization {...b.reference} /> : "交互图的文件路径无效。"}
              </div>
            );
          case "math":
            return (
              <div key={key} {...range} className="md-block">
                {formula(b.text)}
              </div>
            );
          case "code":
            return (
              <div key={key} {...range} className="md-block">
                {b.closed && b.lang.toLowerCase() === "mermaid" ? <MermaidBlock key={b.text} text={b.text} /> : <CodeBlock lang={b.lang} text={b.text} />}
              </div>
            );
          case "heading":
            return (
              <div key={key} {...range} className={`md-block md-h md-h${Math.min(b.level, 3)}`}>
                {inline(b.text)}
              </div>
            );
          case "list":
            return (
              <div key={key} {...range} className="md-block">
                {renderList(b.list, inline)}
              </div>
            );
          case "table":
            return (
              <div key={key} {...range} className="md-block md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {b.header.map((h, c) => (
                        <th key={c}>{inline(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c}>{inline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "quote":
            return (
              <blockquote key={key} {...range} className="md-block md-quote">
                {inline(b.text)}
              </blockquote>
            );
          default:
            return (
              <p key={key} {...range} className="md-block md-p">
                {inline(b.text)}
              </p>
            );
        }
      })}
    </div>
  );
}
