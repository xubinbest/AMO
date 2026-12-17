import { useCallback, useEffect, useState } from "react";
import type { SkillChange, SkillEntry, SkillLibraryState, SkillSource } from "@amo-studio/protocol";
import { pickDirectory } from "../folders/FolderPicker.js";
import { call, type HostLink } from "../host/client.js";
import "./skills.css";

const labels: Record<SkillSource, string> = {
  enabled: "已启用", disabled: "已停用", system: "Codex 内置", codex: "Codex", claude: "Claude Code", agents: ".agents",
};
const groups = { installed: "Studio", local: "本机发现", system: "内置" };
type Group = keyof typeof groups;
const groupOf = (entry: SkillEntry): Group => entry.source === "system" ? "system" : entry.source === "enabled" || entry.source === "disabled" ? "installed" : "local";

export function SkillsPage({ link, onDirty, isolated }: { link: HostLink; onDirty: (dirty: boolean) => void; isolated: boolean }) {
  const [state, setState] = useState<SkillLibraryState | null>(null);
  const [group, setGroup] = useState<Group>("installed");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<{ item: SkillEntry; initial: string; text: string } | null>(null);
  const dirty = !!editor && editor.text !== editor.initial;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const run = useCallback(async (work: () => Promise<void>) => {
    setError("");
    setNotice("");
    setBusy(true);
    try { await work(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }, []);
  const load = useCallback((target?: string) => run(async () => {
    const data = await call(link, "GET /api/skills", {}, undefined, target ? { target } : {});
    setState(data);
    setFilter("");
    if (!target || data.target !== target) setGroup("installed");
  }), [link, run]);
  useEffect(() => { void load(); }, [load]);
  if (!state) return <section className="settings-section">{error ? <span role="alert" className="form-error">{error}</span> : "正在读取…"}</section>;

  const { entries, target } = state;
  const label = state.targets.find((t) => t.id === target)?.label;
  const ref = ({ folder, source, revision }: SkillEntry) => ({ folder, source, revision, target });
  const matching = entries.filter((e) => groupOf(e) === group && [e.name, e.description, labels[e.source]].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  const change = (body: SkillChange, message: string) => run(async () => {
    const data = await call(link, "POST /api/skills/change", {}, body);
    setState(data);
    setEditor(null);
    setNotice(message);
    if (body.action === "copy" || body.action === "install") {
      setGroup("installed");
      setFilter("");
    }
    window.dispatchEvent(new Event("amo:skills-changed"));
  });

  async function install(item?: SkillEntry) {
    const path = item ? "" : await pickDirectory();
    if (!item && !path) return;
    const from = item ? labels[item.source] + " · " + item.name : path;
    if (!window.confirm(`将「${from}」及其附带文件复制到「${label}」并启用？\nSkill 可包含脚本和操作指令，请只安装可信内容。`)) return;
    await change(item ? { action: "copy", ...ref(item) } : { action: "install", target, path: path! }, "已安装并启用。");
  }

  const open = (item: SkillEntry) => run(async () => {
    const { text } = await call(link, "POST /api/skills/read", {}, ref(item));
    setEditor({ item, text, initial: text });
  });
  const alert = error && <span className="form-error" role="alert">{error}</span>;

  if (editor) {
    const { item, text, initial } = editor;
    const editable = groupOf(item) === "installed";
    const back = () => {
      if (text !== initial && !window.confirm("放弃对 SKILL.md 的修改？")) return;
      setError("");
      setEditor(null);
    };
    return (
      <section className="settings-section skill-editor" aria-label="SKILL.md">
        <div className="settings-row">
          <button type="button" className="btn-ghost small" disabled={busy} onClick={back}>返回列表</button>
          <span className="settings-heading">{item.name}</span>
          <span className="settings-hint">{labels[item.source]}</span>
          <span className="spacer" />
          {editable && <button type="button" className="btn-primary small" disabled={busy || initial === text} onClick={() => void change({ ...ref(item), action: "edit", text }, "已保存 SKILL.md。")}>保存修改</button>}
        </div>
        <span className="settings-hint">{editable ? `只修改「${label}」里的副本，name 需与目录名 ${item.folder} 一致。` : "只读预览。仅可编辑安装到 Studio 的副本。"}</span>
        {alert}
        <textarea className="field" spellCheck={false} aria-label="SKILL.md 内容" readOnly={!editable || busy} value={text} onChange={(e) => setEditor({ ...editor, text: e.target.value })} />
      </section>
    );
  }

  return (
    <>
      <section className="settings-section" aria-label="Skills">
        <div className="settings-row">
          <span className="settings-heading">Skills</span>
          <span className="spacer" />
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void load(target)}>刷新</button>
          <button type="button" className="btn-primary small" disabled={busy} onClick={() => void install()}>从文件夹安装</button>
        </div>
        <label className="settings-row">
          <span className="settings-label">管理渠道</span>
          <select className="field" value={target} disabled={busy} onChange={(e) => { setGroup("installed"); void load(e.target.value); }}>
            {state.targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <span className="settings-hint">选择含 <code>SKILL.md</code> 的文件夹，或从「本机发现」安装。{target === "claude" ? "Claude 各渠道共用，修改后请在新会话中输入 /amo-studio: 查看。" : "Codex 各渠道独立，在会话中输入 / 查看。"}</span>
        {!isolated && target !== "claude" && <span className="settings-hint">共用终端配置时，停用或卸载只影响 Studio 副本，终端里的同名技能仍可用。如果安装后看不到技能，请更新 Codex CLI。</span>}
        {alert}
        {notice && <span className="settings-hint" role="status">{notice}</span>}
        {state.warnings.map((w, i) => <span key={i} className="form-error">{w}</span>)}
      </section>
      <section className="settings-section skill-list" aria-label="Skill 列表">
        <div className="settings-row">
          {(Object.keys(groups) as Group[]).map((key) => (
            key !== "system" || target !== "claude" ? <button type="button" key={key} className="btn-ghost small" aria-pressed={group === key} onClick={() => { setGroup(key); setFilter(""); setNotice(""); setError(""); }}>
              {groups[key]} · {entries.filter((e) => groupOf(e) === key).length}
            </button> : null
          ))}
          <input className="field" type="search" value={filter} placeholder="搜索名称或描述" aria-label="搜索 Skill" onChange={(e) => setFilter(e.target.value)} />
        </div>
        {group === "local" && <span className="settings-hint">扫描 ~/.codex/skills、~/.claude/skills 和 ~/.agents/skills。同名 Skill 可查看内容后选择一个来源。</span>}
        {group === "system" && <span className="settings-hint">由 Codex 维护，文件只读。会话实际可用的技能以 / 菜单为准。</span>}
        {!matching.length && <div className="skill-empty">
          <span>{filter ? "没有匹配的 Skill" : group === "installed" ? "此渠道还没有安装 Skill" : group === "system" ? "此渠道尚无内置 Skill" : "未发现本机 Skill"}</span>
          {group === "installed" && !filter && <button type="button" className="btn-ghost small" onClick={() => setGroup("local")}>查看本机 Skill</button>}
        </div>}
        {matching.map((item) => {
          const enabled = item.source === "enabled";
          const duplicate = entries.some((e) => groupOf(e) !== "local" && e.name.toLowerCase() === item.name.toLowerCase());
          return (
            <div key={item.source + item.folder} className="skill-row" data-testid={`skill-${item.source}-${item.folder}`}>
              <div className="settings-row">
                <strong className="skill-name">{item.name}</strong>
                <span className={enabled ? "skill-on" : "settings-hint"}>{labels[item.source]}</span>
                <span className="spacer" />
                <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void open(item)}>{group === "installed" ? "查看 / 编辑" : "查看"}</button>
                {group === "local" && (duplicate ? <span className="settings-hint">已有同名技能</span> :
                  <button type="button" className="btn-ghost small" disabled={busy || !!item.problem} onClick={() => void install(item)}>安装</button>)}
                {group === "installed" && <>
                  <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void change({ ...ref(item), action: enabled ? "disable" : "enable" }, enabled ? "已停用，文件已保留。" : "已启用。")}>{enabled ? "停用" : "启用"}</button>
                  <button type="button" className="btn-ghost small" disabled={busy} onClick={() => {
                    if (window.confirm(`卸载「${label}」中的 ${item.name}？\n将删除这份副本及其中的修改，原始安装来源保持不变。`)) void change({ ...ref(item), action: "remove" }, "已卸载。");
                  }}>卸载</button>
                </>}
              </div>
              {item.problem ? <span className="form-error">{item.problem}</span> : <span className="settings-hint skill-description" title={item.description}>{item.description}</span>}
            </div>
          );
        })}
      </section>
    </>
  );
}
