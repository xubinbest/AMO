import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileLink, useFileLinks } from "../files/FileLinks.js";
import { fileName } from "../files/paths.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import type { VisualizationReference } from "../lib/markdown.js";
import { readTextFile } from "../lib/openin.js";

// The fragment may contain scripts. As with the whiteboard, give it an opaque origin and no Studio APIs,
// credentials or external resources. The only messages the parent acts on are its own frame's size and errors.
function frameDocument(fragment: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:">
<style>
:root {
  color-scheme: ${colorScheme()}; background: var(--background);
  --background: light-dark(#fbfaf7, #181b1f); --foreground: light-dark(#22201c, #e6e8eb);
  --muted: light-dark(#efede8, #25292e); --muted-foreground: light-dark(#736e65, #adb2b8);
  --card: var(--background); --card-foreground: var(--foreground); --popover: var(--card); --popover-foreground: var(--foreground);
  --primary: var(--foreground); --primary-foreground: var(--background);
  --secondary: var(--muted); --secondary-foreground: var(--foreground); --accent: var(--muted); --accent-foreground: var(--foreground);
  --border: light-dark(#d6d1c8, #43494f); --input: var(--border); --ring: var(--blue);
  --blue: light-dark(#2467bb, #80b8ff); --orange: light-dark(#ba6225, #f3a569); --green: light-dark(#16815e, #5bcc9b);
  --red: light-dark(#c03c43, #fc8383); --purple: light-dark(#7852b9, #b59afc); --yellow: light-dark(#9c7515, #edc25d);
  --destructive: var(--red); --viz-series-1: var(--green); --viz-series-2: var(--orange); --viz-series-3: var(--blue);
  --viz-series-4: var(--purple); --viz-series-5: var(--yellow); --viz-series-6: var(--red);
}
body { display: flow-root; margin: 0; color: var(--foreground); font: 15px/1.5 system-ui, sans-serif; }
button, input, select { font: inherit; color: inherit; }
button, .cursor-interaction { cursor: pointer; }
</style>
<script>
addEventListener("message", e => {
  if (e.source === parent && e.data?.type === "visualize.theme") document.documentElement.style.colorScheme = e.data.scheme;
});
addEventListener("error", e => {
  if (e.error) parent.postMessage({ type: "visualize.error" }, "*");
});
addEventListener("securitypolicyviolation", () => parent.postMessage({ type: "visualize.blocked" }, "*"));
addEventListener("DOMContentLoaded", () => {
  new ResizeObserver(() => parent.postMessage({ type: "visualize.size", height: document.body.offsetHeight }, "*")).observe(document.body);
});
</script></head><body>${fragment}</body></html>`;
}

const colorScheme = () => getComputedStyle(document.documentElement).colorScheme === "dark" ? "dark" : "light";

type Preview = { document?: string; notice?: string };

async function loadPreview(link: HostLink, path: string, taskId?: string): Promise<Preview> {
  // Never try a remote path on this computer. Only read the copy the owner allowed Studio to fetch.
  const remote = taskId ? await call(link, "POST /api/remote/files", {}, { taskId, path }) : null;
  if (taskId && (remote?.kind !== "html" || !remote.path)) return { notice: "无法读取远程交互图文件。" };
  const file = await readTextFile(link, { path: remote ? remote.path : path });
  if (file.tooLarge) return { notice: "文件过大，无法显示交互图。" };
  if (!file.text?.trim()) return { notice: "文件为空或无法读取，无法显示交互图。" };
  return { document: frameDocument(file.text), notice: remote?.stale };
}

export function ReplyVisualization(props: VisualizationReference) {
  const files = useFileLinks();
  if (!files) return <>{fileName(props.path)}</>;
  return <Visualization key={JSON.stringify([files.link.url, files.remoteTask, props.path])} {...props} link={files.link} taskId={files.remoteTask} />;
}

function Visualization({ path, wide, link, taskId }: VisualizationReference & { link: HostLink; taskId?: string }) {
  const container = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [warning, setWarning] = useState("");
  useEffect(() => {
    let live = true;
    const observer = new IntersectionObserver((entries) => {
      if (!live || !entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      loadPreview(link, path, taskId).then((result) => {
        if (live) setPreview(result);
      }, (err) => {
        if (!live) return;
        if (taskId && err instanceof HostApiError) setPreview({ notice: err.message });
        else if (err instanceof HostApiError && err.status === 404) setPreview({ notice: "找不到交互图文件，可能已被移动或删除。" });
        else setPreview({ notice: "无法读取交互图文件。" });
      });
    }, { rootMargin: "200px" });
    observer.observe(container.current!);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [link, taskId, path]);

  useLayoutEffect(() => {
    if (!preview?.document) return;
    const onMessage = (event: MessageEvent) => {
      const el = frame.current;
      if (!el || event.source !== el.contentWindow) return;
      const data = event.data;
      if (data?.type === "visualize.size" && Number.isFinite(data.height)) el.style.height = `${Math.min(1000, Math.max(48, data.height))}px`;
      if (data?.type === "visualize.error") setWarning("交互图运行出错，可能显示不完整。");
      if (data?.type === "visualize.blocked") setWarning("交互图引用了外部资源，预览可能不完整。");
    };
    window.addEventListener("message", onMessage);
    // Electron's srcdoc can follow the OS even when Studio has an explicit theme. Keep the current selection intact.
    const syncTheme = () => frame.current?.contentWindow?.postMessage({ type: "visualize.theme", scheme: colorScheme() }, "*");
    const theme = new MutationObserver(syncTheme);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const system = matchMedia("(prefers-color-scheme: dark)");
    system.addEventListener("change", syncTheme);
    return () => {
      window.removeEventListener("message", onMessage);
      theme.disconnect();
      system.removeEventListener("change", syncTheme);
    };
  }, [preview]);

  return (
    <div ref={container} className="reply-visualization" data-wide={wide || undefined}>
      {preview?.document && <iframe ref={frame} title={`交互图 · ${fileName(path)}`} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={preview.document} />}
      {!preview && <span>正在加载交互图…</span>}
      {preview?.notice && <span>{preview.notice}</span>}
      {warning && <span>{warning}</span>}
      {preview && <FileLink path={path} className="md-link">{fileName(path)}</FileLink>}
    </div>
  );
}
