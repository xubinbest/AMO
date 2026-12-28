import { useEffect, useState } from "react";
import type { RemoteProjectDirectory } from "@amo-studio/protocol";
import { IconFile } from "../attach/icons.js";
import { useDragWidth } from "../lib/dragWidth.js";
import "./directoryTree.css";

type Tree = {
  load(parts: string[], page: number): Promise<RemoteProjectDirectory>;
  selected?: string[];
  select?(parts: string[]): void;
  refresh: number;
};

/** A folder asks for just its current page, and only while expanded. Its ancestor chain and key fix its path. */
function Folder({ tree, parts, name }: { tree: Tree; parts: string[]; name: string }) {
  const root = !parts.length;
  const selected = tree.selected;
  const contains = selected && parts.every((p, i) => selected[i] === p);
  const current = contains && selected.length === parts.length;
  const [open, setOpen] = useState(root || !!contains);
  const [page, setPage] = useState(0);
  const [listing, setListing] = useState<RemoteProjectDirectory | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const { load, refresh } = tree;
  useEffect(() => {
    if (!open) return;
    let stopped = false;
    setError("");
    load(parts, page).then((data) => {
      if (!stopped) setListing(data);
    }).catch((err: unknown) => {
      if (stopped) return;
      setListing(null);
      setError(err instanceof Error ? err.message : String(err));
    });
    return () => { stopped = true; };
    // The parent keys folders by name. Selecting an unrelated folder shouldn't reload this one.
  }, [load, open, page, refresh, retry]);

  const pick = () => {
    if (tree.select) tree.select(parts);
    setOpen(tree.select && !current ? true : !open);
  };
  return (
    <div className="dir-branch">
      <div className="dir-line" data-selected={current || undefined}>
        <button type="button" className="dir-arrow" aria-label={`${open ? "折叠" : "展开"} ${name}`} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "▾" : "▸"}</button>
        <button type="button" className="dir-folder" aria-pressed={tree.select ? !!current : undefined} aria-expanded={open} title={name} onClick={pick}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
            <path d="M1.5 3.5h5l1.5 2h6.5v7h-13z" strokeLinejoin="round" />
          </svg>
          <span>{name}</span>
          {current && <span aria-hidden="true" className="dir-tick">✓</span>}
        </button>
      </div>
      {open && (
        <div className="dir-children">
          {error ? <div className="dir-message form-error" role="alert">{error}<button type="button" className="link-btn primary" onClick={() => setRetry(retry + 1)}>重试</button></div>
            : !listing ? <div className="dir-message drawer-note" role="status">读取中…</div>
            : !listing.total ? <div className="dir-message drawer-note">此目录没有可显示的内容</div>
            : listing.entries.map((entry) => entry.folder ? (
              <Folder key={entry.name} name={entry.name} tree={tree} parts={[...parts, entry.name]} />
            ) : <div key={entry.name} className="dir-file" title={entry.name}><IconFile /><span>{entry.name}</span></div>)}
          {listing && listing.pages > 1 && (
            <div className="dir-pages drawer-note">
              <button type="button" className="link-btn" disabled={!listing.page} onClick={() => setPage(listing.page - 1)}>上一页</button>
              {listing.page + 1} / {listing.pages}
              <button type="button" className="link-btn" disabled={listing.page + 1 === listing.pages} onClick={() => setPage(listing.page + 1)}>下一页</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function DirectoryTree({ label, title, note, close, ...tree }: Omit<Tree, "refresh"> & {
  label: string;
  title: string;
  note?: string;
  close(): void;
}) {
  const [refresh, setRefresh] = useState(0);
  const width = useDragWidth("amo.directoryWidth", 306, 220, 540, true);
  return (
    <div className="dir-dock">
      {width.handle("目录宽度")}
      <aside className="dir-panel" style={{ width: width.width }} aria-label={title} data-testid="directory-tree">
        <div className="dir-heading">
          <strong>{title}</strong>
          <span className="spacer" />
          <button type="button" className="link-btn" onClick={() => setRefresh(refresh + 1)}>刷新</button>
          <button type="button" className="link-btn" onClick={close} aria-label="隐藏目录">收起</button>
        </div>
        {note && <div className="dir-note">{note}</div>}
        <div className="dir-scroll">
          <Folder name={label} parts={[]} tree={{ ...tree, refresh }} />
        </div>
        <div className="dir-foot drawer-note">仅显示名称，略过链接和以点开头的条目</div>
      </aside>
    </div>
  );
}
