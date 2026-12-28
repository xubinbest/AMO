import { Fragment, useEffect, useState } from "react";
import type { RemoteProjectDirectory, RemoteProjectOffer } from "@amo-studio/protocol";
import { IconFile } from "../attach/icons.js";
import { call, type HostLink } from "../host/client.js";
import type { RemoteTarget } from "./remoteTargets.js";

/** RemoteProjectBar remounts on a change of device or owner settings. */
export function RemoteDirectory({ link, target, offer }: { link: HostLink; target: RemoteTarget; offer: RemoteProjectOffer }) {
  const [location, setLocation] = useState<{ parts: string[]; page: number }>({ parts: [], page: 0 });
  const [listing, setListing] = useState<RemoteProjectDirectory | null>(null);
  const [error, setError] = useState("");
  const { account, device } = target;
  const { revision, latest } = offer;
  const { parts } = location;
  const go = (parts: string[], page = 0) => setLocation({ parts, page });
  const approved = latest?.state === "approved" ? latest.id : null;

  useEffect(() => {
    let cancelled = false;
    setListing(null);
    setError("");
    call(link, "POST /api/remote/project-directory", {}, { account, device, revision, ...location })
      .then((result) => { if (!cancelled) setListing(result); })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
  }, [link, account, device, revision, location, approved]);

  return (
    <section className="remote-dir" aria-label="远程目录" data-testid="remote-directory">
      <div className="pick-row">
        <nav aria-label="当前目录" className="remote-dir-path">
          {[offer.label, ...parts].map((name, i) => (
            <Fragment key={i}>
              {i > 0 && <span aria-hidden="true">›</span>}
              {i === parts.length ? <span aria-current="page">{name}</span> : (
                <button type="button" className="link-btn primary" onClick={() => go(parts.slice(0, i))}>{name}</button>
              )}
            </Fragment>
          ))}
        </nav>
        {!!parts.length && <button type="button" className="btn-ghost small" onClick={() => go(parts.slice(0, -1))}>上一级</button>}
        <button type="button" className="btn-ghost small" disabled={!listing && !error} onClick={() => go(parts, listing?.page)}>刷新</button>
      </div>
      {error ? <span className="form-error" role="alert">{error}</span>
        : !listing ? <span className="drawer-note" role="status">正在读取目录…</span>
        : !listing.total ? <span className="drawer-note" role="status">此目录没有可显示的内容</span>
        : (
          <div className="remote-dir-list">
            {listing.entries.map(({ name, folder }) => folder ? (
              <button type="button" key={name} onClick={() => go([...parts, name])}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
                  <path d="M1.5 3.5h5l1.5 2h6.5v7h-13z" strokeLinejoin="round" />
                </svg>
                <span>{name}</span>
              </button>
            ) : <div key={name}><IconFile /><span>{name}</span></div>)}
          </div>
        )}
      {listing && (
        <div className="pick-row drawer-note">
          <span>{listing.total} 项 · 不显示链接和以点开头的名称{parts.length > 0 && " · 新项目仍建在根目录下"}</span>
          {listing.pages > 1 && (
            <>
              <span className="spacer" />
              <button type="button" className="btn-ghost small" disabled={!listing.page} onClick={() => go(parts, listing.page - 1)}>上一页</button>
              {listing.page + 1} / {listing.pages}
              <button type="button" className="btn-ghost small" disabled={listing.page + 1 === listing.pages} onClick={() => go(parts, listing.page + 1)}>下一页</button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
