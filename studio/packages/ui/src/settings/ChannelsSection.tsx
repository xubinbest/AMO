import { isMac } from "../lib/platform.js";
import { useEffect, useState, type ReactNode } from "react";
import { CHANNEL_KIND_LABEL, RUNTIME_LABELS, type ChannelKind, type CredentialStatus, type ModelChannel, type ModelProfile, type ProfileEndpoint, type StudioSettings } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { balanceText, useBalance } from "../lib/balance.js";
import { Mark } from "../chat/pickers.js";
import { CredentialMessage, type SettingsMessage } from "./CredentialsSection.js";
import { ModelDefaultsSection } from "./ModelDefaultsSection.js";
import { AutoCompactSection } from "./AutoCompactSection.js";

// 设置 → 模型 → 渠道. S18 (2026-10-18): a list on the left, in two parts — 支持的渠道 (built in) and 第三方 (the person's
// own Claude and Codex endpoints, added as one or the other) — and the chosen channel's page on the right: what it runs
// on, its key and balance, 「在模型选择里隐藏」, its sign-in or DSH clone (`extra`), the order and defaults of its models,
// and its own 自动压缩点.

/** What a built-in channel is, in a few words. */
const BUILTIN_SUB: Record<string, string> = {
  "codex-default": "Codex · 本机 Codex 的登录（ChatGPT 订阅）",
  "claude-glm": "Claude Code · 智谱 GLM Coding Plan",
  "claude-subscription": "Claude Code · Claude 订阅",
  "dsh-deepseek": "DSH · DeepSeek 官方（桌面版登录的账号或 API Key）",
  "agy-gemini": "Google 官方 CLI · ACP",
};

/** A third-party channel's scheme, as the list and the page call it. */
export const SCHEME: Record<ChannelKind, string> = { codex: "Codex 方案", claude: "Claude 方案", dsh: "DSH 方案" };

function subOf(p: ModelProfile, c: ModelChannel | undefined, isolated: boolean): string {
  if (isolated && p.id === "codex-default") return "Codex · ChatGPT 官方账号";
  if (isolated && p.id === "claude-subscription") return "Claude Code · Claude 官方账号";
  if (c?.route) return `Codex · ${c.route.members.length} 条线路 · ${c.route.failover ? "自动故障转移" : "仅使用首选"}`;
  if (c) return `${CHANNEL_KIND_LABEL[c.kind]} · ${c.baseUrl.replace(/^https?:\/\//, "")}`;
  return BUILTIN_SUB[p.id] ?? (p.runtime === "claude" ? "Claude Code" : RUNTIME_LABELS[p.runtime]);
}

/** The person's own channels, following `profiles.updated`. */
export function useChannels(link: HostLink): [ModelChannel[], () => void] {
  const [list, , reload] = useLiveResource<ModelChannel[]>({ load: () => call(link, "GET /api/channels"), initial: [], reloadOn: (e) => e.type === "profiles.updated" }, [link]);
  return [list, reload];
}

/** One row of the list on the left. */
export function ChannelNavItem({ profile, channel, selected, onSelect }: { profile: ModelProfile; channel: ModelChannel | undefined; selected: boolean; onSelect(): void }) {
  const macNote = profile.custom ? "第三方 API" : profile.runtime === "dsh" ? "官方账号 / Key" : profile.id === "claude-glm" ? "智谱官方 API" : profile.id === "codex-default" || profile.id === "claude-subscription" ? "官方账号" : null;
  const note = channel?.route ? "路由组" : (isMac && macNote) || (channel ? SCHEME[channel.kind] : profile.runtime === "agy" ? "Google CLI · ACP" : RUNTIME_LABELS[profile.runtime]);
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      className={`models-nav-item${profile.hidden || profile.unavailable ? " hidden" : ""}`}
      onClick={onSelect}
      title={profile.unavailable ? `${profile.label}（${profile.unavailable}）` : profile.hidden ? `${profile.label}（已隐藏）` : profile.label}
      data-testid="channel-nav"
      data-id={profile.id}
    >
      <Mark profile={profile} />
      <span className="models-nav-text">
        <span className="models-nav-name">{profile.label}</span>
        <span className="models-nav-sub">
          {note}
          {profile.unavailable ? " · 不可用" : profile.hidden ? " · 已隐藏" : ""}
        </span>
      </span>
    </button>
  );
}

/**
 * 问题 #14 (2026-11-03): where Claude 订阅 and GPT send requests, as the person's own Claude Code / Codex setup has it
 * (ccswitch and the like rewrite it). Read when the page opens and on 重新读取; nothing for profiles Studio routes itself.
 */
function EndpointRow({ link, profileId }: { link: HostLink; profileId: string }) {
  const [endpoint, setEndpoint] = useState<ProfileEndpoint | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let live = true;
    setLoading(true);
    call(link, "GET /api/profiles/:id/endpoint", { id: profileId })
      .then((e) => {
        if (!live) return;
        setEndpoint(e);
        setError("");
      })
      .catch((err) => live && setError(err instanceof HostApiError ? err.message : String(err)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [link, profileId, tick]);
  useEffect(() => {
    setEndpoint(null);
    setError("");
  }, [profileId]);
  if (!endpoint && !error) return null;
  return (
    <div className="channel-endpoint" data-testid="channel-endpoint">
      <span className="channel-endpoint-lab">请求地址</span>
      <span className="channel-endpoint-val">
        <span className="channel-endpoint-line">
          <span className="channel-endpoint-url" data-testid="channel-endpoint-url">
            {endpoint ? endpoint.url || "（没有）" : "—"}
          </span>
          <button type="button" className="btn-ghost small" disabled={loading} onClick={() => setTick((t) => t + 1)} title="重新读取当前渠道的请求地址" data-testid="channel-endpoint-reload">
            {loading ? "读取中…" : "重新读取"}
          </button>
        </span>
        {endpoint && <span className="settings-hint">{endpoint.from ? `来自 ${endpoint.from}` : "没有另设，用官方默认地址"}</span>}
        {endpoint?.problem && <span className="form-error">{endpoint.problem}</span>}
        {error && <span className="form-error">读不到请求地址：{error}</span>}
      </span>
      {endpoint?.model && (
        <>
          <span className="channel-endpoint-lab">配置的模型</span>
          <span className="channel-endpoint-val">
            <span className="channel-endpoint-url">{endpoint.model}</span>
            <span className="settings-hint">{endpoint.modelFrom ? `来自 ${endpoint.modelFrom}；` : ""}会话里另选了模型的以选的为准</span>
          </span>
        </>
      )}
      {endpoint && (
        <>
          <span />
          <span className="settings-hint">{endpoint.note}</span>
        </>
      )}
    </div>
  );
}

/** Changing homes while a model is running could resume an existing thread under a different login. */
function AccountIsolation({ link, active, next }: { link: HostLink; active: boolean; next: boolean }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save(value: boolean) {
    setSaving(true);
    setError("");
    try {
      await call(link, "PUT /api/settings", {}, { nextIsolatedModelAccounts: value });
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : "保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <label className="settings-row feature-row channel-extra">
      <input type="checkbox" checked={next} disabled={saving} onChange={(e) => void save(e.target.checked)} data-testid="isolate-model-accounts" />
      <span className="feature-text">
        <span className="settings-label">在 Studio 单独登录 GPT 和 Claude</span>
        <span className="settings-hint">开启后，Codex 各渠道使用独立目录，Claude 官方账号与终端分开。需要重新登录，旧会话可能要切回原设置才能继续。</span>
        {next !== active && <strong role="status">{next ? "已选择独立登录" : "已选择沿用终端登录"}。等会话结束后，完全退出 Studio 再打开即可生效。</strong>}
        {error && <span className="form-error" role="alert">{error}</span>}
      </span>
    </label>
  );
}

/** The chosen channel's page. */
export function ChannelPage({
  link,
  settings,
  profile,
  channel,
  credentials,
  extra,
  onEdit,
  onRemoved,
}: {
  link: HostLink;
  settings: StudioSettings | null;
  profile: ModelProfile;
  channel: ModelChannel | undefined;
  credentials: readonly CredentialStatus[] | null;
  extra?: ReactNode;
  onEdit(c: ModelChannel): void;
  onRemoved(c: ModelChannel): void;
}) {
  const { balance, loading, refresh } = useBalance(link, profile);
  const [message, setMessage] = useState<SettingsMessage>(null);
  const [confirm, setConfirm] = useState(false);
  // Shown at once; the Host's profiles.updated (or a refusal) settles it.
  const [hidden, setHidden] = useState(!!profile.hidden);
  useEffect(() => setHidden(!!profile.hidden), [profile.hidden]);
  useEffect(() => {
    setMessage(null);
    setConfirm(false);
  }, [profile.id]);

  // The built-in DeepSeek on DSH says how it signs in (account or key) in its own section below (2026-11-03).
  const cred = profile.credentialId && !profile.custom && profile.runtime !== "dsh" ? credentials?.find((x) => x.id === profile.credentialId) : undefined;
  const keyState = channel?.route ? null : channel
    ? channel.keyFrom
      ? `Key：沿用旧 AMO 的 ${channel.keyFrom.toUpperCase()}`
      : channel.keySaved
        ? "Key 已保存"
        : "Key 未设置"
    : cred && !cred.writable
      ? cred.saved
        ? "Key 已保存（旧 AMO 设置里的）"
        : "Key 未设置：在旧 AMO 设置里保存"
      : null;
  const keyOk = channel ? channel.keySaved : !!cred?.saved;

  async function toggleHidden(next: boolean) {
    setHidden(next);
    setMessage(null);
    try {
      await call(link, "PUT /api/profiles/:id/hidden", { id: profile.id }, { hidden: next });
    } catch (err) {
      setHidden(!!profile.hidden);
      setMessage({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    }
  }

  async function remove(c: ModelChannel) {
    setMessage(null);
    try {
      await call(link, "DELETE /api/channels/:id", { id: c.id });
      onRemoved(c);
    } catch (err) {
      setMessage({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    }
  }

  return (
    <div className="channel-page" data-testid="channel-page" data-id={profile.id}>
      <section className="settings-section" aria-label="连接">
        <div className="channel-head">
          <Mark profile={profile} />
          <span className="channel-name">
            <b data-testid="channel-title">{profile.label}</b>
            <span className="channel-sub" title={channel?.baseUrl}>
              {subOf(profile, channel, !!settings?.isolatedModelAccounts)}
            </span>
          </span>
          <label className="channel-hide" title="在新建任务、新会话等处的模型选择里不列出这个渠道；已经在用它的会话照常">
            <input type="checkbox" checked={hidden} onChange={(e) => void toggleHidden(e.target.checked)} aria-label={`在模型选择里隐藏 ${profile.label}`} data-testid="channel-hidden" />
            在模型选择里隐藏
          </label>
        </div>
        {(keyState || channel || profile.balance) && (
          <div className="channel-meta">
            {channel && <span className="scheme-chip">{channel.route ? "路由组" : isMac ? "第三方 API" : SCHEME[channel.kind]}</span>}
            {keyState && <span className={`credential-state${keyOk ? " saved" : ""}`}>{keyState}</span>}
            {channel?.model && !channel.models?.length && <span className="channel-model mono">{channel.model}</span>}
            {!!channel?.models?.length && <span className="channel-model mono" title={channel.models.join("\n")}>{channel.models.length > 1 ? `${channel.models[0]} 等 ${channel.models.length} 个` : channel.models[0]}</span>}
            {profile.balance && (
              <button type="button" className={`balance-chip${balance && !balance.ok ? " bad" : ""}`} disabled={loading} onClick={refresh} title={balance ? `${balanceText(balance)}\n查询于 ${new Date(balance.checkedAt).toLocaleTimeString()}；点击重新查询` : "查询余额"} data-testid="channel-balance">
                {loading ? "查询中…" : balance ? balanceText(balance) : "查余额"}
              </button>
            )}
            <span className="spacer" />
            {channel && (
              <button type="button" className="btn-ghost small" onClick={() => onEdit(channel)} data-testid="channel-edit">
                编辑
              </button>
            )}
            {channel &&
              (confirm ? (
                <>
                  <button type="button" className="btn-danger small" onClick={() => void remove(channel)} data-testid="channel-remove-confirm">
                    确认删除
                  </button>
                  <button type="button" className="btn-ghost small" onClick={() => setConfirm(false)}>
                    取消
                  </button>
                </>
              ) : (
                <button type="button" className="btn-ghost small" onClick={() => setConfirm(true)} data-testid="channel-remove">
                  删除
                </button>
              ))}
          </div>
        )}
        {/* A page with its own section (Claude Code, the DSH clone) says there what is missing. */}
        {profile.unavailable && !extra && (
          <span className="form-error channel-unavailable" data-testid="channel-unavailable">
            现在不能用：{profile.unavailable}
          </span>
        )}
        {!profile.custom && <EndpointRow link={link} profileId={profile.id} />}
        {(profile.id === "codex-default" || profile.id === "claude-subscription") && settings?.nextIsolatedModelAccounts !== undefined && (
          <AccountIsolation link={link} active={!!settings.isolatedModelAccounts} next={settings.nextIsolatedModelAccounts} />
        )}
        <CredentialMessage message={message} />
        {extra && <div className="channel-extra">{extra}</div>}
      </section>
      <ModelDefaultsSection key={`defaults-${profile.id}`} link={link} settings={settings} profileId={profile.id} channel={channel?.route ? undefined : channel} />
      <AutoCompactSection key={`compact-${profile.id}`} link={link} settings={settings} profile={profile} />
    </div>
  );
}
