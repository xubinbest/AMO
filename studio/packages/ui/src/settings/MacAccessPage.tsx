import { useEffect, useState } from "react";
import type { MacAccess, MacAccessInfo, MacAccessKind, MacAccessResult, MacAccessTarget, Workspace } from "@amo-studio/protocol";

const screenStatus = { "not-determined": "尚未请求", granted: "已允许", denied: "已拒绝", restricted: "受限制", unknown: "状态未知" };

export function MacAccessPage({ api, workspaces, openMcp }: { api: MacAccess; workspaces: Workspace[]; openMcp(): void }) {
  const [info, setInfo] = useState<MacAccessInfo>();
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api.info().then((next) => { if (active) setInfo(next); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [api, refresh]);

  const folders = workspaces.filter((w) => !w.archivedAt).map((w) => ({ id: w.id, name: w.builtin ? "公共目录" : w.name, address: w.path }));
  const others = info?.copies?.filter((path) => path !== info.bundle) ?? [];
  return <>
    <section className="settings-section" aria-label="系统权限">
      <div className="settings-row">
        <span className="settings-heading">系统权限</span>
        <span className="spacer" />
        <button className="btn-ghost small" type="button" onClick={() => { setFailed(false); setInfo(undefined); setRefresh((n) => n + 1); }}>刷新列表</button>
      </div>
      {!info ? <span role="status" className="settings-hint">{failed ? "无法读取工作台信息，请重试。" : "正在读取…"}</span> : <>
        <span className="settings-hint mac-access-path">当前应用　{info.bundle}</span>
        {info.signing === "adhoc" && <span className="settings-hint">当前使用临时签名。更新后可能需要重新授权。建议打包时使用固定的 Apple 签名身份。</span>}
        {info.signing === "certificate" && <span className="settings-hint">应用使用 Apple 证书签名。</span>}
        {others.length > 0 && <div className="settings-hint mac-access-path">系统还找到了其他安装副本，请核对正在使用的路径。{others.map((path) => <div key={path}>{path}</div>)}</div>}
        <details className="settings-hint">
          <summary>授权列表里有两个 AMO Studio，或开关已开仍连不上？</summary>
          {info.copies === null ? "未能查询安装副本。" : ""}系统可能保留旧版授权，工作台无法直接读取授权列表。请先检测目标服务。如果系统明确拒绝，检查「隐私与安全性 → 本地网络」。调整后重新检测，必要时等任务结束后完全退出并重新打开工作台。
        </details>
      </>}
    </section>
    {info && <>
      <AccessCheck api={api} kind="network" targets={info.servers ?? []} openMcp={openMcp} error={info.servers === null} />
      <AccessCheck api={api} kind="folder" targets={folders} />
      <section className="settings-section" aria-label="其他权限">
        <div className="settings-row">
          <strong>录屏与系统录音</strong>
          <span className="settings-hint">录屏 · {screenStatus[info.screen]}</span>
          <span className="spacer" />
          <SettingsLink api={api} section="screen" />
        </div>
        <span className="settings-hint">查看器在后台打开时可能查询窗口列表。日常对话和代码审阅无需开启录屏。</span>
        <strong>钥匙串</strong>
        <span className="settings-hint">保存或使用第三方模型密钥时，macOS 可能询问是否允许 amo-keychain 访问 AMO Studio 的条目。此页不读取密钥。</span>
      </section>
    </>}
  </>;
}

function SettingsLink({ api, section }: { api: MacAccess; section: MacAccessKind | "screen" }) {
  const [failed, setFailed] = useState(false);
  return <>
    <button type="button" className="link-btn" onClick={() => { setFailed(false); void api.open(section).catch(() => setFailed(true)); }}>
      {section === "network" ? "打开隐私与安全性" : "打开系统设置"}
    </button>
    {failed && <span role="alert" className="settings-hint error">请手动打开系统设置中的「隐私与安全性」。</span>}
  </>;
}

function AccessCheck({ api, kind, targets, openMcp, error }: { api: MacAccess; kind: MacAccessKind; targets: MacAccessTarget[]; openMcp?(): void; error?: boolean }) {
  const network = kind === "network";
  const title = network ? "本地网络" : "文件和文件夹";
  const [selected, setSelected] = useState("");
  const target = targets.find((t) => t.id === selected) ?? targets[0];
  return <section className="settings-section" aria-label={title}>
    <div className="settings-row">
      <strong>{title}</strong>
      <span className="spacer" />
      <SettingsLink api={api} section={kind} />
    </div>
    {target ? <>
      <span className="settings-hint">{network ? "分别检测工作台和后台直连，不发送密钥。由工作台启动的网关可使用工作台的网络权限。实际结果请看 MCP 握手检测。" : "检查项目目录或外置磁盘上的文件夹，不写入文件。"}</span>
      {network && openMcp && <button type="button" className="link-btn" onClick={openMcp}>前往 MCP 设置检测握手</button>}
      <Probe key={target.id + target.address} api={api} kind={kind} target={target} targets={targets} select={setSelected} />
    </> : <div className="settings-row">
      <span className="settings-hint">{error ? "无法获取 MCP 列表，请刷新重试。" : network ? "尚未在工作台配置 HTTP 或 SSE 服务。" : "暂无可检查的项目目录。"}</span>
      {openMcp && <button type="button" className="link-btn" onClick={openMcp}>前往 MCP 设置</button>}
    </div>}
  </section>;
}

function Probe({ api, kind, target, targets, select }: { api: MacAccess; kind: MacAccessKind; target: MacAccessTarget; targets: MacAccessTarget[]; select(id: string): void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MacAccessResult>();
  async function check() {
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await api.check(kind, target.id, target.address));
    } catch {
      setResult({ status: "warning", title: "检测未完成", detail: "请检查工作台连接后重试。" });
    } finally {
      setBusy(false);
    }
  }
  return <>
    <div className="settings-row">
      <select className="field" aria-label={kind === "network" ? "MCP 服务" : "项目目录"} title={target.address} value={target.id} onChange={(e) => select(e.target.value)} disabled={busy}>
        {targets.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.address}</option>)}
      </select>
      <button className="btn-primary small" type="button" disabled={busy} onClick={() => void check()}>
        {busy ? "检测中…" : result ? "重新检测" : kind === "network" ? "检测连接" : "检测目录"}
      </button>
    </div>
    {result && <div role="status" className="mac-access-result settings-hint" data-status={result.status}><strong>{result.title}</strong>{result.detail}</div>}
  </>;
}
