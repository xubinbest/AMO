import { useEffect, useRef, useState } from "react";
import type { ModelProfile, Session, SessionOptions, SessionPreset } from "@amo-studio/protocol";
import { capabilitiesOf } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { activeModel, optionsSummary, sameOptions, useProfileChoices } from "../lib/choices.js";
import { rememberPick } from "../lib/recents.js";
import { EffortBars, FastToggle, Mark, nextEffort, PermissionTiles, pickLabel } from "./pickers.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { remoteMcpOld, SessionMcpTray, useSessionMcp } from "../mcp/SessionMcp.js";
import { SwitchChannelDialog } from "./SwitchChannelDialog.js";

// Under the composer: what the session runs with — model, effort, permissions — each one click away
// (design/ui-directions/new-task.html, "会话中切换"). Clicking the model or the permissions opens that group above the
// composer; the effort bars are clicked directly. Same-channel changes stay on the native thread. A channel
// change has its own preview and confirmation, even when the destination offers the same model.

type Tray = "model" | "permission" | "mcp" | null;

export function SessionOptionsBar({
  link,
  session,
  profile,
  profiles,
  channelBlock,
  presets,
  disabled,
  remote,
}: {
  link: HostLink;
  session: Session;
  profile: ModelProfile | undefined;
  profiles: readonly ModelProfile[];
  channelBlock: string | null;
  presets: readonly SessionPreset[];
  disabled: boolean;
  /**
   * 远程选 MCP (2026-11-17): a remote task's copy — the computer it runs on, whether it lists its MCP (an older Studio
   * does not: the button is greyed, saying so) and whether it can be changed now (granted, not archived).
   */
  remote?: { name: string; mcp: boolean; writable: boolean };
}) {
  const { choices, error } = useProfileChoices(link, session.profileId);
  const [tray, setTray] = useState<Tray>(null);
  const [switchingFrom, setSwitchingFrom] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const mcp = useSessionMcp(link, session, !!remote?.mcp);
  const mcpOn = mcp.state?.entries.filter((e) => e.on).length ?? 0;
  const mine = presets.filter((p) => p.profileId === session.profileId);
  const model = choices ? activeModel(choices, session.options) : undefined;
  const when = session.runtime === "claude" ? "立即生效" : "下一轮生效";

  useEffect(() => {
    if (disabled || (switchingFrom && switchingFrom !== session.profileId)) {
      setSwitchingFrom(null);
      setTray((t) => t === "mcp" ? t : null);
    }
  }, [session.profileId, disabled, switchingFrom]);

  useEffect(() => {
    if (!tray) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setTray(null);
    };
    window.addEventListener("keydown", close);
    window.addEventListener("mousedown", close);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("mousedown", close);
    };
  }, [tray]);

  useEffect(() => {
    if (!note || note.error) return;
    const t = setTimeout(() => setNote(null), 3200);
    return () => clearTimeout(t);
  }, [note]);

  // Fast is sent only when it is what changed: presets carry model, effort and permissions, not speed.
  async function apply(next: SessionOptions, what: string, fast?: boolean) {
    setBusy(true);
    setTray(null);
    try {
      await call(
        link,
        "PATCH /api/sessions/:id/options",
        { id: session.id },
        fast === undefined ? { model: next.model ?? null, effort: next.effort ?? null, permission: next.permission ?? null } : { fast },
      );
      setNote({ text: `${what}，${when}` });
    } catch (err) {
      setNote({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  const setModel = (id: string, label: string) => {
    const next: SessionOptions = { ...session.options, model: id };
    // An effort the new model does not take falls back to its default.
    const m = choices?.models.find((x) => x.id === id);
    if (m && next.effort && !m.efforts.includes(next.effort)) delete next.effort;
    rememberPick({ profileId: session.profileId, model: m?.isDefault ? null : id });
    void apply(next, `型号换成「${label}」`);
  };
  const setEffort = (effort: string) => void apply({ ...session.options, effort }, "思考强度已改");
  const setFast = (on: boolean) => void apply(session.options, on ? "Fast 已开" : "Fast 已关", on);
  const setPermission = (id: string) => void apply({ ...session.options, permission: id }, `权限换成「${choices?.permissions.find((p) => p.id === id)?.label ?? id}」`);

  // Alt M: models, Alt P: permissions, Alt E: one effort up.
  useEffect(() => {
    if (disabled || switchingFrom) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey) return;
      const k = e.key.toLowerCase();
      if (k === "m" || k === "p") {
        e.preventDefault();
        const want: Tray = k === "m" ? "model" : "permission";
        setTray((t) => (t === want ? null : want));
      } else if (k === "e" && model) {
        e.preventDefault();
        const next = nextEffort(model.efforts, session.options.effort ?? model.defaultEffort);
        if (next) setEffort(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The model by name also when it is the profile's default ("Opus 5.5", not just "Claude").
  const label = pickLabel(profile, model?.id ?? session.options.model ?? null, choices?.models);
  const permission = choices?.permissions.find((p) => p.id === (session.options.permission ?? choices.defaultPermission));

  return (
    <div className="session-options" ref={box}>
      {tray === "mcp" && (
        <div className="tray" role="dialog" aria-label="MCP" data-testid="options-tray">
          <SessionMcpTray link={link} session={session} state={mcp.state} onState={mcp.setState} disabled={remote ? !remote.writable : disabled} {...(remote ? { remote: remote.name } : {})} />
        </div>
      )}
      {switchingFrom && switchingFrom === session.profileId && !disabled && (
        <SwitchChannelDialog link={link} session={session} sourceModel={model?.label ?? session.options.model} profiles={profiles} blocked={channelBlock}
          onClose={() => setSwitchingFrom(null)}
          onSwitched={(channel) => {
            setSwitchingFrom(null);
            setNote({ text: `已切换到「${channel}」` });
          }}
        />
      )}
      {tray && tray !== "mcp" && (choices || tray === "model") && (
        <div className="tray" role="dialog" aria-label={tray === "model" ? "换型号" : "权限"} data-testid="options-tray">
          <div className="tray-h">
            {tray === "model" ? "换型号" : "权限"}
            <span className="tray-note">{tray === "model" ? `${profile?.label ?? "当前渠道"} 内换型号，上下文不变，${when}` : when}</span>
            <kbd>{tray === "model" ? "Alt M" : "Alt P"}</kbd>
          </div>
          {tray === "model" ? (
            <>
              <div className="tray-row" role="group" aria-label="型号">
                {choices?.models.map((m) => (
                  <button key={m.id} type="button" className="mtile" aria-pressed={model?.id === m.id} disabled={busy || disabled} title={m.description} onClick={() => setModel(m.id, m.label)}>
                    <Mark profile={profile} small />
                    <span className="mtile-main">{m.label}</span>
                  </button>
                ))}
              </div>
              {!choices && (error ? <span className="form-error">{error}</span> : <span className="tray-note">正在读取型号…</span>)}
              <div className="tray-row switch-channel-row">
                <button type="button" className="btn-ghost small" data-testid="switch-channel" disabled={disabled || busy || !!channelBlock}
                  onClick={() => { setTray(null); setSwitchingFrom(session.profileId); }}>切换渠道…</button>
                <span className="tray-note">{channelBlock ?? "可先查看会带给新渠道的对话记录"}</span>
              </div>
            </>
          ) : choices && (
            <>
              <PermissionTiles choices={choices} value={session.options.permission ?? null} onChange={setPermission} disabled={busy} />
              <SandboxHint
                link={link}
                workspaceId={session.workspaceId}
                active={session.runtime === "dsh" && (session.options.permission ?? choices.defaultPermission) === "workspace-write"}
                onUseFull={() => setPermission(DSH_FULL_ACCESS)}
              />
            </>
          )}
        </div>
      )}
      <div className="status-line" data-testid="session-options" title={optionsSummary(choices, session.options)}>
        <button
          type="button"
          className="seg-btn"
          aria-expanded={tray === "model"}
          title={`${profile?.label ?? session.profileId} · ${label.main}，点击更换型号或渠道`}
          disabled={disabled}
          onClick={() => setTray((t) => (t === "model" ? null : "model"))}
          onContextMenu={(e) => {
            // Right click: the same models, as on the tiles elsewhere.
            e.preventDefault();
            setTray("model");
          }}
          data-testid="switch-model"
        >
          <Mark profile={profile} small />
          <span>{label.main}</span>
        </button>
        {model && model.efforts.length > 0 && (
          <EffortBars efforts={model.efforts} value={session.options.effort ?? null} fallback={model.defaultEffort} onChange={setEffort} disabled={disabled || busy} small />
        )}
        {capabilitiesOf(session.runtime).fast && <FastToggle fast={model?.fast} value={session.options.fast} onChange={setFast} disabled={disabled || busy} small when={when} />}
        <button
          type="button"
          className="seg-btn"
          aria-expanded={tray === "permission"}
          disabled={disabled || !choices}
          onClick={() => setTray((t) => (t === "permission" ? null : "permission"))}
          data-testid="switch-permission"
        >
          <span aria-hidden="true">⛨</span>
          <span>{permission?.label ?? "默认权限"}</span>
        </button>
        {(session.runtime !== "remote" || remote) && (
          <button
            type="button"
            className="seg-btn"
            aria-expanded={tray === "mcp"}
            disabled={!!remote && !remote.mcp}
            onClick={() => {
              if (tray !== "mcp") mcp.refresh();
              setTray((t) => (t === "mcp" ? null : "mcp"));
            }}
            title={remote ? (remote.mcp ? `这个会话用 ${remote.name} 上的哪些 MCP（Studio 自带的 amo 一直都在）` : remoteMcpOld(remote.name)) : "这个会话用哪些 MCP（Studio 自带的 amo 一直都在）"}
            data-testid="switch-mcp"
          >
            <span>MCP{mcp.state ? ` ${mcpOn}` : ""}</span>
          </button>
        )}
      </div>
      {mine.map((p) => (
        <button
          key={p.id}
          type="button"
          className={`preset-chip${sameOptions(p.options, session.options) ? " active" : ""}`}
          aria-pressed={sameOptions(p.options, session.options)}
          disabled={disabled || busy}
          title={optionsSummary(choices, p.options)}
          onClick={() => void apply(p.options, `已换成预设「${p.name}」`)}
          data-testid="preset-chip"
        >
          {p.name}
        </button>
      ))}
      {note && (
        <span className={note.error ? "form-error" : "applied"} role={note.error ? "alert" : "status"} data-testid="options-note">
          {note.error ? note.text : `✓ ${note.text}`}
        </span>
      )}
    </div>
  );
}
