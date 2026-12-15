import { useEffect, useState } from "react";
import type { RemoteModelChoices, RemoteModelPick } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { effortLabel } from "../lib/choices.js";

type Query = { profile: string } & ({ account: string; device: string } | { task: string });
type Loaded = { key: string; models: RemoteModelChoices; error?: string; pick: RemoteModelPick };

/** Never consult this computer's profiles or reuse choices across devices or channels. */
export function useRemoteModelPick(link: HostLink, query: Query | null) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [refresh, setRefresh] = useState(0);
  const key = query ? JSON.stringify([link.url, query, refresh]) : "";
  useEffect(() => {
    let cancelled = false;
    setLoaded(null);
    if (!query) return;
    void call(link, "GET /api/remote/model-choices", {}, undefined, query).then(
      (models) => { if (!cancelled) setLoaded({ key, models, pick: {} }); },
      () => { if (!cancelled) setLoaded({ key, models: [], pick: {}, error: "暂时读不到型号，可使用设备默认值" }); },
    );
    return () => { cancelled = true; };
    // The key includes the entire request, not the identity of the caller's query object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const current = key && loaded?.key === key ? loaded : null;
  return {
    current,
    pick: current?.pick ?? {},
    choose: (pick: RemoteModelPick) => { if (current) setLoaded({ ...current, pick }); },
    reload: () => setRefresh((n) => n + 1),
  };
}

export function RemoteModelPicker({ state, disabled, legacy }: { state: ReturnType<typeof useRemoteModelPick>; disabled: boolean; legacy: boolean }) {
  if (legacy) return <span className="drawer-note">使用执行设备的默认型号和思考强度。更新那台设备的 Studio 后可在这里选择。</span>;
  const { current, pick, choose, reload } = state;
  if (!current) return <span role="status" className="drawer-note">正在读取执行设备的型号…</span>;
  const { models, error } = current;
  const fallback = models.find((m) => m.isDefault);
  const active = pick.model ? models.find((m) => m.id === pick.model) : fallback;
  const name = (m: RemoteModelChoices[number]) => m.label && m.label.toLowerCase() !== m.id.toLowerCase() ? `${m.label} · ${m.id}` : m.id;
  return (
    <div className="model-row remote-model-picker">
      {models.length ? (
        <label className="inline-field">
          型号
          <select aria-label="远程型号" data-testid="remote-model-id" disabled={disabled} value={pick.model ?? ""} onChange={(e) => choose(e.target.value ? { model: e.target.value } : {})}>
            <option value="">{fallback ? `设备默认 · ${name(fallback)}` : "设备默认"}</option>
            {models.map((m) => <option key={m.id} value={m.id}>{name(m)}</option>)}
          </select>
        </label>
      ) : <span className="drawer-note">{error ?? "该渠道只提供设备默认型号"}</span>}
      {active && active.efforts.length > 0 && (
        <label className="inline-field">
          思考强度
          <select aria-label="远程思考强度" data-testid="remote-model-effort" disabled={disabled} value={pick.effort ?? ""} onChange={(e) => choose({ model: active.id, ...(e.target.value ? { effort: e.target.value } : {}) })}>
            <option value="">{active.defaultEffort ? `默认 · ${effortLabel(active.defaultEffort)}` : "默认"}</option>
            {active.efforts.map((effort) => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
          </select>
        </label>
      )}
      <button type="button" className="btn-ghost small" onClick={reload} disabled={disabled} title="重新读取型号，恢复设备默认值">{error ? "重试" : "刷新型号"}</button>
    </div>
  );
}
