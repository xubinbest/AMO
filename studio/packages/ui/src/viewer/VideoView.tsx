import { useEffect, useRef, useState } from "react";
import type { HostLink } from "../host/client.js";
import { fileName } from "../files/paths.js";
import { openInDefault, type FileRef } from "../lib/openin.js";
import { useRemoteReview } from "../remote/reviewer.js";

/** Native controls keep playback local. FileContent remounts this view on reload, including after a failed decode. */
export function VideoView({ link, file, url, active }: { link: HostLink; file: FileRef; url: string; active: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  const remote = useRemoteReview();

  // The 文件 page stays mounted under 改动. Pause its audio and keep the person's position.
  useEffect(() => {
    if (!active) video.current?.pause();
  }, [active]);

  if (remote) return <div className="fp-empty" role="alert">远程任务暂不支持预览视频。</div>;
  if (error) return (
    <div className="fp-empty" role="alert">
      {error}{" "}
      <button type="button" className="btn-ghost small" onClick={() => openInDefault(link, file).catch(() => setError("打不开视频，请检查文件是否还在原位置。"))}>
        用系统播放器打开
      </button>
    </div>
  );
  return (
    <video
      ref={video}
      className="fp-video"
      data-testid="file-preview-video"
      aria-label={fileName(file.path)}
      controls
      controlsList="nodownload noremoteplayback"
      playsInline
      preload="metadata"
      src={url}
      onError={() => setError("无法预览视频，文件可能已移动、损坏或使用了不支持的编码。")}
    />
  );
}
