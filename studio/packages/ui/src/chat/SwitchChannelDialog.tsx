import { useEffect, useMemo, useState } from "react";
import type { ModelProfile, Session, SessionSwitchPreview, SessionSwitchTarget } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { defaultModel, optionsSummary, useProfileChoices } from "../lib/choices.js";
import { pickable, profileLabel } from "../lib/profiles.js";
import { rememberPick } from "../lib/recents.js";
import { Mark, RISKY_PERMISSIONS } from "./pickers.js";

const message = (err: unknown) => err instanceof HostApiError ? err.message : String(err);

// Use the destinations the Host tied to this preview. Even a hidden channel can receive history through a route.
function Recipients({ sites }: Pick<SessionSwitchPreview, "sites">) {
  if (!sites.length) return <div className="switch-channel-hint">接收地址由这台电脑的 CLI 配置决定。</div>;
  const addresses = new Map<string, string[]>();
  for (const site of sites) addresses.set(site.baseUrl, [...(addresses.get(site.baseUrl) ?? []), site.label]);
  return (
    <div className="switch-channel-hint" data-testid="switch-channel-recipients">
      {sites.length > 1 && <div>路由组中的以下渠道都可能收到消息</div>}
      {[...addresses].map(([url, labels]) => <div key={url}>{labels.join("、")} · <bdi>{url}</bdi></div>)}
    </div>
  );
}

export function SwitchChannelDialog({ link, session, sourceModel, profiles, blocked, onClose, onSwitched }: {
  link: HostLink;
  session: Session;
  sourceModel?: string;
  profiles: readonly ModelProfile[];
  blocked: string | null;
  onClose(): void;
  onSwitched(label: string): void;
}) {
  const [profileId, setProfileId] = useState("");
  const [modelId, setModelId] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const source = profiles.find((p) => p.id === session.profileId);
  const targets = pickable(profiles).filter((p) => p.id !== session.profileId && p.runtime !== "remote");
  const target = targets.find((p) => p.id === profileId);
  const { choices, error } = useProfileChoices(link, target?.id);
  const model = choices && (modelId ? choices.models.find((m) => m.id === modelId) : defaultModel(choices));
  const invalid = profileId && !target ? "所选渠道已不可用，请重新选择" : modelId && choices && !model ? "所选型号已不可用，请重新选择" : null;
  const problem = blocked ?? invalid ?? error;

  // Tie each answer to the exact selection that requested it. Never enable confirmation with the
  // previous token, even for the render before a changed channel's effect runs.
  const request = useMemo<SessionSwitchTarget | null>(() => {
    if (!target || !choices || problem) return null;
    return { profileId: target.id, ...(model ? { model: model.id } : {}) };
  }, [target, choices, model, problem, session.updatedAt, retry]);
  const [answer, setAnswer] = useState<{ request: SessionSwitchTarget; preview?: SessionSwitchPreview; error?: string } | null>(null);
  useEffect(() => {
    if (!request) return;
    let live = true;
    call(link, "POST /api/sessions/:id/switch-preview", { id: session.id }, request).then(
      (preview) => { if (live) setAnswer({ request, preview }); },
      (err: unknown) => { if (live) setAnswer({ request, error: message(err) }); },
    );
    return () => { live = false; };
  }, [link, session.id, request]);
  const result = answer?.request === request ? answer : null;
  const preview = result?.preview;
  const permission = choices?.permissions.find((p) => p.id === preview?.options.permission);

  async function confirm() {
    if (!request || !preview || !target || busy) return;
    setBusy(true);
    try {
      const switched = await call(link, "POST /api/sessions/:id/switch", { id: session.id }, { ...request, token: preview.token });
      rememberPick({ profileId: switched.profileId, model: model?.isDefault ? null : switched.options.model ?? null });
      onSwitched(target.label);
    } catch (err) {
      setAnswer({ request, error: message(err) });
      setBusy(false);
    }
  }

  return (
    <Modal portal className="switch-channel" label="切换渠道" testId="switch-channel-dialog" busy={busy} onClose={onClose}>
      <div className="modal-title">切换渠道</div>
      <div className="switch-channel-source">
        当前渠道 <Mark profile={source} small />
        <span>{source ? profileLabel(source) : session.profileId}{sourceModel && ` · ${sourceModel}`}</span>
      </div>
      <div className="switch-channel-fields">
        <label>目标渠道
          <select className="field" value={target?.id ?? ""} disabled={!targets.length || busy} data-testid="switch-channel-profile"
            onChange={(e) => { setProfileId(e.target.value); setModelId(""); }}>
            <option value="" disabled>{targets.length ? "请选择渠道" : "没有其他可用渠道"}</option>
            {targets.map((p) => (
              <option key={p.id} value={p.id}>{profileLabel(p)}</option>
            ))}
          </select>
        </label>
        <label>目标型号
          <select className="field" value={model?.id ?? ""} disabled={!choices?.models.length || busy} data-testid="switch-channel-model" onChange={(e) => setModelId(e.target.value)}>
            {!model && <option value="" disabled>{!target ? "请先选择渠道" : error ? "读取失败" : !choices ? "正在读取…" : choices.models.length ? "请选择型号" : "渠道默认型号"}</option>}
            {choices?.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
      </div>
      {problem || result?.error ? (
        <div role="alert" className="form-error">
          {problem ?? result?.error}
          {error && <button type="button" className="link-btn primary" onClick={() => { setProfileId(""); setModelId(""); }}>重新选择渠道</button>}
          {result?.error && <button type="button" className="link-btn primary" onClick={() => setRetry((n) => n + 1)}>重新预览</button>}
        </div>
      ) : preview && target ? (
        <>
          <Recipients sites={preview.sites} />
          <div className="switch-channel-mode" data-testid="switch-channel-mode">
            <b>{preview.resume ? "恢复这个渠道原来的对话" : "在这个渠道新建对话"}</b>
            <span title={permission?.description}>{optionsSummary(choices, preview.options)}</span>
          </div>
          {permission && (RISKY_PERMISSIONS.has(permission.id) || permission.id === "full-access") && (
            <div className="switch-channel-warning">切换后仍有完全访问权限，执行命令前不会再询问你。</div>
          )}
          <div className="switch-channel-preview">
            <div className="switch-channel-head">
              <b>随下一条消息发送的记录</b>
              {preview.omitted > 0 && <span>因长度限制，已省略或截短 {preview.omitted} 条</span>}
            </div>
            <pre data-testid="switch-channel-history" tabIndex={0}>{preview.history || "没有需要补发的记录"}</pre>
          </div>
          {preview.history && (
            <div className="switch-channel-warning">
              你发出下一条普通消息时，Studio 会把上面的记录一起发给「{target.label}」。请先检查是否包含密钥或其他敏感内容。
            </div>
          )}
        </>
      ) : (
        <div className="switch-channel-hint" role="status">
          {!targets.length ? "可在「设置 → 模型」中添加渠道或取消隐藏。" : !target ? "选择渠道后，可预览将发给它的对话记录。" : "正在准备预览…"}
        </div>
      )}
      <div className="switch-channel-actions">
        <span className="switch-channel-hint">保留当前 Studio 会话和记录</span>
        <span className="spacer" />
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn-primary" data-testid="switch-channel-confirm" disabled={!preview || busy} onClick={() => void confirm()}>
          {busy ? "正在切换…" : "确认切换"}
        </button>
      </div>
    </Modal>
  );
}
