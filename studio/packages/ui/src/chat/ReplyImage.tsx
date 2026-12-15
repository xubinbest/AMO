import { useEffect, useRef, useState, type ReactNode } from "react";
import { REMOTE_INLINE_IMAGE_BYTES, remoteFileKind } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import type { PreviewReference } from "../lib/markdown.js";
import { rawFileUrl } from "../lib/openin.js";
import { useFileLinks } from "../files/FileLinks.js";
import { useExistingPath } from "../files/exists.js";
import { fileName, parseInlinePath, parseLinkTarget } from "../files/paths.js";

/** Only files. Opening a conversation must not contact sites named in model output. */
export function replyPreviews(): PreviewReference {
  const seen = new Set<string>();
  return (kind, target, alt, fallback) => {
    const mention = kind === "code" ? parseInlinePath(target) : parseLinkTarget(target);
    if (!mention || mention.line || remoteFileKind(mention.path) !== "image") return fallback;
    const { path } = mention;
    if (/[\x00-\x1f]/.test(path) || /^(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:/i.test(path)) return fallback;
    const normalized = path.startsWith("/") ? path : path.replaceAll("\\", "/");
    const key = /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return fallback;
    seen.add(key);
    return <ReplyImage key={path} path={path} alt={alt || fileName(path)} fallback={fallback} />;
  };
}

type Picture = { path: string; stale?: string };
type Props = { path: string; alt: string; fallback: ReactNode };

function ReplyImage(props: Props) {
  const files = useFileLinks();
  if (!files) return <>{props.fallback}</>;
  return <PictureSource key={JSON.stringify([files.link.url, files.workspaceId, files.remoteTask, props.path])} {...props} link={files.link} workspaceId={files.workspaceId} taskId={files.remoteTask} />;
}

function PictureSource({ link, workspaceId, taskId, path, alt, fallback }: Props & { link: HostLink; workspaceId: string | null; taskId?: string }) {
  const files = useFileLinks()!;
  // Never try a path from a remote reply on the controller, even if an identically named file exists there.
  const local = useExistingPath(link, { workspaceId }, taskId ? null : path);
  const [remote, setRemote] = useState<Picture | null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!taskId || !marker.current) return;
    let live = true;
    const observer = new IntersectionObserver((entries) => {
      if (!live || !entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      call(link, "POST /api/remote/files", {}, { taskId, path, inlineImage: true }).then((file) => {
        if (!live) return;
        if (file.kind === "image" && file.size <= REMOTE_INLINE_IMAGE_BYTES) setRemote(file);
        else setFailed(true);
      }, () => live && setFailed(true));
    }, { rootMargin: "200px" });
    observer.observe(marker.current);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [link.url, link.token, path, taskId]);

  if (failed) return <>{fallback}</>;
  const picture = taskId ? remote : local && !local.dir ? local : null;
  if (!picture) return <>{fallback}{taskId && <span className="reply-image-marker" ref={marker} />}</>;
  const url = rawFileUrl(link, { path: picture.path });
  const target = { file: { path: taskId ? path : picture.path } };
  return (
    <>
      {!loaded && fallback}
      <button
        type="button"
        className="reply-image"
        title={remote?.stale ?? "点击查看大图 · 右键复制或另存为"}
        data-testid="reply-image"
        disabled={!loaded}
        onClick={() => files.open(target)}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          files.menu(e, target, { url, name: fileName(path), img: e.currentTarget.querySelector("img") });
        }}
      >
        <img src={url} alt={alt} loading="lazy" decoding="async" draggable={false} onLoad={() => setLoaded(true)} onError={() => setFailed(true)} />
        {loaded && remote?.stale && <span>{remote.stale}</span>}
      </button>
    </>
  );
}
