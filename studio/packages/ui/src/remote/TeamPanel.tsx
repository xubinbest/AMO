import { useEffect, useMemo, useState } from "react";
import type { LocalRelayState, RemoteState } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { LoginPage, type LoginActions } from "../platform/LoginPage.js";

const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function TeamPanel({ link, remote }: { link: HostLink; remote: RemoteState }) {
  const [relay, setRelay] = useState<LocalRelayState | null>(null);
  const [error, setError] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const [invite, setInvite] = useState("");
  const [confirm, setConfirm] = useState<"stop" | "logout" | null>(null);
  const [copied, setCopied] = useState("");
  const { account } = remote;
  useEffect(() => {
    if (busy) return;
    let live = true;
    const refresh = () => void call(link, "GET /api/remote/relay").then((state) => {
      if (!live) return;
      setRelay(state);
      if (!state.running) setInvite("");
    }).catch((e) => { if (live) setError(message(e)); });
    refresh();
    const interval = setInterval(refresh, 5000);
    return () => { live = false; clearInterval(interval); };
  }, [link, busy, remote.localTeam?.running]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const actions = useMemo<LoginActions>(() => ({
    serverInfo: (server) => call(link, "POST /api/remote/platform/check", {}, { server }),
    async login(server, name, password) {
      setLoggingIn(true);
      setLoginError(null);
      try {
        await call(link, "POST /api/remote/platform/login", {}, { server, name, password, register: false });
      } catch (err) {
        setLoginError(message(err));
      } finally {
        setLoggingIn(false);
      }
    },
    async register(input) {
      setLoginError(null);
      return call(link, "POST /api/remote/platform/login", {}, { ...input, register: true });
    },
  }), [link, relay?.running]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (err) { setError(message(err)); }
    finally { setBusy(false); setConfirm(null); }
  }
  const toggle = (running: boolean) => run(async () => {
    setInvite("");
    setRelay(await call(link, "PUT /api/remote/relay", {}, { running }));
  });
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
    } catch {
      setError("无法复制，请直接选中文字复制。");
    }
  };

  return (
    <div className="team-panel" data-testid="team-panel">
      <section className="team-box" aria-label="本机服务器">
        <div className="team-line">
          <h2 className="pf-h1">本机服务器</h2>
          <span className="team-status" data-running={!!relay?.running} role="status">{!relay ? "读取中…" : relay.running ? "运行中" : "未启动"}</span>
        </div>
        <p className="pf-hint">让团队设备通过这台 Mac 连接。已有团队服务器时，直接登录即可。</p>
        {relay && (relay.running ? (
          <>
            <div className="team-field">
              <strong>局域网地址</strong>
              {relay.addresses.map((url) => (
                <div key={url} className="team-line"><code>{url}</code><button className="link-btn" onClick={() => copy(url)}>{copied === url ? "已复制" : "复制地址"}</button></div>
              ))}
              {!relay.addresses.length && <span className="pf-hint">未找到可分享的地址，请检查网络连接。</span>}
            </div>
            <div className="team-field">
              <div className="team-line">
                <strong>注册邀请口令</strong>
                <button className="link-btn" disabled={busy} onClick={() => invite ? setInvite("") : void run(async () => setInvite((await call(link, "POST /api/remote/relay/invite")).passphrase))}>
                  {invite ? "隐藏" : "显示口令"}
                </button>
              </div>
              {invite && <div className="team-line"><code>{invite}</code><button className="link-btn" onClick={() => copy(invite)}>{copied === invite ? "已复制" : "复制口令"}</button></div>}
              <span className="pf-hint">只分享给可信成员。每次启动会更换口令，已有账号仍能登录。</span>
            </div>
            <button className="btn-ghost danger" disabled={busy} onClick={() => setConfirm("stop")} data-testid="relay-stop">停止服务器</button>
          </>
        ) : (
          <>
            <div className="team-field">
              <strong>局域网 · HTTP · 端口 {relay.port}</strong>
              <span className="pf-hint">仅在可信网络中开启。新成员注册需要邀请口令，接入服务器不会自动获得任务权限。</span>
            </div>
            <button className="btn-primary" disabled={busy} onClick={() => void toggle(true)} data-testid="relay-start">{busy ? "请稍候…" : "启动本机服务器"}</button>
          </>
        ))}
        <p className="pf-hint">关闭窗口后继续在后台运行。完全退出 Studio 时停止，账号和数据保留在本机。</p>
        {(error || relay?.error) && <p className="form-error" role="alert">{error || relay?.error}</p>}
      </section>
      {account ? (
        <section className="team-box" aria-label="团队账号">
          <div className="team-line"><h2 className="pf-h1">团队账号</h2><button className="link-btn" disabled={busy} onClick={() => setConfirm("logout")}>退出登录</button></div>
          <div className="team-field">
            <strong data-testid={remote.enabled ? "team-account" : "remote-account"}>{account.name}</strong>
            <code>{account.server}</code>
          </div>
          {relay && !relay.running && account.server === relay.local && <span className="pf-hint">这个账号使用本机服务器，请先启动服务。</span>}
          <p className="pf-hint">设备配对后，你可以授权指定任务。对方选择此设备新建任务时，会使用这台 Mac 的项目、模型账号和权限。</p>
          {!remote.enabled && <button className="btn-primary" data-testid="remote-enable" disabled={busy || (account.server === remote.localTeam?.local && !remote.localTeam.running)} onClick={() => void run(async () => { await call(link, "PUT /api/remote/enabled", {}, { enabled: true }); })}>打开远程功能</button>}
        </section>
      ) : (
        <LoginPage view={{ servers: [], lastName: null, loggingIn, loginError }} actions={actions} localServer={relay?.running ? relay.local : undefined} />
      )}
      {confirm && (
        <ConfirmDialog title={confirm === "stop" ? "停止本机服务器？" : "退出团队账号？"} action={confirm === "stop" ? "停止服务器" : "退出登录"} danger busy={busy} onCancel={() => setConfirm(null)}
          onConfirm={() => confirm === "stop" ? void toggle(false) : void run(async () => { await call(link, "POST /api/remote/platform/logout"); })}>
          {confirm === "stop" ? "所有连接这台服务器的设备将断开。再次启动后可以重连。" : "这台电脑将关闭远程功能并退出团队账号。本机服务器的运行状态不变。"}
        </ConfirmDialog>
      )}
    </div>
  );
}
