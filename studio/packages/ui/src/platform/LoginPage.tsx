import { useEffect, useState, type FormEvent } from "react";
import { call, serverLabel, type PlatformView, type RegisterResult, type ServerCheck as PlatformCheck } from "./bridge.js";
import type { PlatformCalls } from "../../../platform/src/view.js";
import "./login.css";

type ServerCheck = PlatformCheck & { local?: boolean };
export type LoginActions = Pick<PlatformCalls, "login" | "register"> & { serverInfo(server: string): Promise<ServerCheck> };
const platform: LoginActions = {
  login: (...args) => call("login", ...args),
  register: (input) => call("register", input),
  serverInfo: (s) => call("serverInfo", s),
};

// ---- 登录

/**
 * The register form asks the server (a moment after the address stops changing) whether it is there and wants the
 * invite passphrase; null while asking. `recheck` asks again (a passphrase refused that the form did not ask for).
 */
function useServerCheck(server: string, actions: LoginActions): { check: ServerCheck | null; recheck: () => void } {
  const [check, setCheck] = useState<ServerCheck | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    const s = server.trim();
    setCheck(null);
    if (!s) return;
    let live = true;
    const timer = setTimeout(() => {
      void actions.serverInfo(s)
        .catch((err: unknown): ServerCheck => ({ ok: false, message: err instanceof Error ? err.message : String(err) }))
        .then((r) => live && setCheck(r));
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [server, round, actions]);
  return { check, recheck: () => setRound((n) => n + 1) };
}

export function LoginPage({ view, onHost, actions = platform, localServer }: {
  view: Pick<PlatformView, "servers" | "lastName" | "loggingIn" | "loginError">;
  onHost?: () => void;
  actions?: LoginActions;
  localServer?: string;
}) {
  // 注册 (10-28): the platform is the only place to log in, so people without an account (a new 策划) register here,
  // on the same page; the fields and wording are the relay client's.
  const [mode, setMode] = useState<"login" | "register">("login");
  const [server, setServer] = useState(view.servers[0] ? serverLabel(view.servers[0]) : "");
  const [name, setName] = useState(view.lastName ?? "");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [role, setRole] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);
  const registerMode = mode === "register";
  useEffect(() => {
    if (localServer) setServer((s) => s || serverLabel(localServer));
  }, [localServer]);
  const { check, recheck } = useServerCheck(registerMode ? server : "", actions);
  const invite = check?.ok === true && check.invite && !check.local;
  const busy = view.loggingIn || registering;

  const switchMode = (to: "login" | "register") => {
    setMode(to);
    setPassword("");
    setPassword2("");
    setRegisterError(null);
    // The name filled in from the last login is not the new account's; a name typed here goes along either way.
    if (to === "register" && name === view.lastName) setName("");
    if (to === "login" && !name.trim()) setName(view.lastName ?? "");
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!registerMode) return void actions.login(server, name, password).catch(() => undefined);
    if (password !== password2) return setRegisterError("两次输入的密码不一样");
    setRegisterError(null);
    setRegistering(true);
    void actions.register({ server, name, password, role, ...(invite ? { passphrase } : {}) })
      .catch((err: unknown): RegisterResult => ({ ok: false, code: "error", message: err instanceof Error ? err.message : String(err) }))
      .then((r) => {
        // Done: the account is there and the page has moved on to 工具.
        setRegistering(false);
        if (r.ok) return;
        setRegisterError(r.message);
        if (r.code === "unauthorized" && !invite) recheck();
      });
  };

  return (
    <div className="pf-login">
      <form className="pf-login-card" onSubmit={submit} aria-label={registerMode ? "注册" : "登录"}>
        <h1 className="pf-h1">{registerMode ? "注册账号" : "登录 AMO 平台"}</h1>
        <p className="pf-hint">
          {registerMode
            ? "账号建在团队服务器（AMO 中转）上，和中转里用的是同一个账号。注册好就直接登录平台。"
            : !onHost ? "使用团队服务器账号登录。登录凭据保存在这台 Mac 的钥匙串中。"
            : "用团队服务器（AMO 中转）的账号登录。登录以后才能安装和更新工具；登录只存在这台电脑上，按你的 Windows 用户加密。"}
        </p>
        <label className="pf-label">
          服务器地址
          <input className="field" value={server} onChange={(e) => setServer(e.target.value)} placeholder="例如 172.16.8.85:47120" autoFocus={!server} spellCheck={false} />
        </label>
        {localServer && serverLabel(localServer) !== server.trim() && (
          <button type="button" className="pf-link" onClick={() => setServer(serverLabel(localServer))}>使用本机服务器</button>
        )}
        {view.servers.length > 0 && (
          <div className="pf-recent" role="group" aria-label="最近用过的服务器">
            <span className="pf-hint">最近用过：</span>
            {view.servers.map((s) => (
              <button key={s} type="button" className="pf-chip" aria-pressed={serverLabel(s) === server.trim()} onClick={() => setServer(serverLabel(s))}>
                {serverLabel(s)}
              </button>
            ))}
          </div>
        )}
        {registerMode && server.trim() && <ServerCheckLine check={check} />}
        {registerMode ? (
          <>
            <label className="pf-label">
              名字
              <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="团队里大家认得的名字" maxLength={32} autoComplete="username" spellCheck={false} />
            </label>
            <div className="pf-pair">
              <label className="pf-label">
                密码
                <input className="field" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="至少 4 位" autoComplete="new-password" />
              </label>
              <label className="pf-label">
                再输一次密码
                <input className="field" type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} autoComplete="new-password" />
              </label>
            </div>
            <label className="pf-label">
              <span>
                负责什么 <span className="pf-faint">（可不填，AI 会看这个来决定问谁）</span>
              </span>
              <input className="field" value={role} onChange={(e) => setRole(e.target.value)} placeholder="比如：程序 · 战斗" maxLength={60} spellCheck={false} />
            </label>
            {invite && (
              <label className="pf-label">
                <span>
                  邀请口令 <span className="pf-faint">（这台服务器设了口令，问管服务器的人要）</span>
                </span>
                <input className="field" type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} spellCheck={false} />
              </label>
            )}
            {registerError && (
              <p className="form-error" role="alert">
                {registerError}
              </p>
            )}
            <button type="submit" className="btn-primary pf-login-btn" disabled={busy || !server.trim() || !name.trim() || !password || check === null}>
              {registering ? "正在注册…" : "注册并登录"}
            </button>
          </>
        ) : (
          <>
            <label className="pf-label">
              名字
              <input className="field" value={name} onChange={(e) => setName(e.target.value)} autoFocus={!!server && !name} spellCheck={false} />
            </label>
            <label className="pf-label">
              密码
              <input className="field" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus={!!server && !!name} />
            </label>
            {view.loginError && (
              <p className="form-error" role="alert">
                {view.loginError}
              </p>
            )}
            <button type="submit" className="btn-primary pf-login-btn" disabled={busy || !server.trim() || !name.trim()}>
              {view.loggingIn ? "正在登录…" : "登录"}
            </button>
          </>
        )}
        <div className="pf-login-foot">
          {registerMode ? (
            <button type="button" className="pf-link" onClick={() => switchMode("login")} disabled={busy}>
              已有账号，去登录
            </button>
          ) : (
            <button type="button" className="pf-link" onClick={() => switchMode("register")} disabled={busy}>
              没有账号？注册一个
            </button>
          )}
          {/* Without a login too (R4-12): a Studio that does not open, with the server away. */}
          {onHost && <button type="button" className="pf-link" onClick={onHost} data-testid="pf-login-host">
            Studio 打不开？看后台、打包日志
          </button>}
        </div>
      </form>
    </div>
  );
}

/** Under the address while registering: whether the server is there, its name, whether it wants the passphrase. */
function ServerCheckLine({ check }: { check: ServerCheck | null }) {
  if (!check)
    return (
      <p className="pf-server-check dim" role="status">
        ◐ 正在问服务器…
      </p>
    );
  if (!check.ok)
    return (
      <p className="pf-server-check warn" role="status">
        ! {check.message}
      </p>
    );
  return (
    <p className="pf-server-check ok" role="status" data-testid="pf-server-check">
      ✓ 服务器在线{check.name ? ` · ${check.name}` : ""}
      {check.local ? " · 本机注册自动填写邀请口令" : check.invite ? " · 注册要邀请口令" : ""}
    </p>
  );
}
