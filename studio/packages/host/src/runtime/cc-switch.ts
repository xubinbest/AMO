import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SwitchCandidate, SwitchImportResult } from "@amo-studio/protocol";
import { ChannelError, selectedModels, type ChannelRegistry } from "./channels.js";
import type { ModelSource } from "./site-models.js";
import { tomlTables } from "./endpoints.js";

// CC Switch 4, read-only. Never consult the live CLI config, proxy backups, desktop profiles or OAuth sessions.
// Only an explicit model query or import reads a key. The UI never gets settings_config or a raw error.
const metadata = `SELECT id, app_type, name, is_current,
  CASE WHEN app_type='codex' THEN json_extract(settings_config,'$.config') END AS config,
  json_extract(settings_config,'$.env.ANTHROPIC_BASE_URL') AS url,
  coalesce(json_extract(settings_config,'$.env.ANTHROPIC_MODEL'),json_extract(settings_config,'$.model')) AS model,
  json_extract(settings_config,'$.env.ANTHROPIC_DEFAULT_HAIKU_MODEL') AS small,
  json_extract(settings_config,'$.env.ANTHROPIC_DEFAULT_SONNET_MODEL') AS sonnet,
  json_extract(settings_config,'$.env.ANTHROPIC_DEFAULT_OPUS_MODEL') AS opus,
  CASE
    WHEN app_type='codex' AND json_type(settings_config,'$.auth.OPENAI_API_KEY')='text' THEN '$.auth.OPENAI_API_KEY'
    WHEN app_type='codex' AND json_type(settings_config,'$.env.OPENAI_API_KEY')='text' THEN '$.env.OPENAI_API_KEY'
    WHEN app_type='claude' AND json_type(settings_config,'$.env.ANTHROPIC_AUTH_TOKEN')='text' THEN '$.env.ANTHROPIC_AUTH_TOKEN'
    WHEN app_type='claude' AND json_type(settings_config,'$.env.ANTHROPIC_API_KEY')='text' THEN '$.env.ANTHROPIC_API_KEY'
  END AS field
  FROM providers WHERE app_type IN ('claude','codex') AND lower(coalesce(category,'')) <> 'official'
  AND json_valid(settings_config) ORDER BY app_type DESC, is_current DESC, name, id`;

type Row = { id: string; app_type: SwitchCandidate["kind"]; name: string; is_current: number; config: unknown; url: unknown; model: unknown; small: unknown; sonnet: unknown; opus: unknown; field: string | null };
const hash = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const sensitive = /(?:sk-|bearer\s+|token=|api[_-]?key=|[\da-z_-]{56,})/i;
const modelName = (s: unknown) => typeof s === "string" && /^[\w.:\[\]/+-]{1,100}$/.test(s) && !sensitive.test(s) ? s : null;

function address(value: unknown): string {
  if (typeof value !== "string" || value.length > 300 || /[?#\s\\]/.test(value) || sensitive.test(value)) return "";
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password || /(^|\.)(openai\.com|chatgpt\.com|anthropic\.com|claude\.ai)$/i.test(u.hostname)) return "";
    return u.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function candidate(row: Row, registry: ChannelRegistry, taken: Set<string>) {
  const kind = row.app_type;
  const ref = hash(kind, row.id); // Same URL (or even the same model) can have several independent plans.
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const original = /[\x00-\x1f]|[\u202a-\u202e\u2066-\u2069]/.test(name) || sensitive.test(name) ? "" : name.slice(0, 40);
  let label = original;
  let model = modelName(row.model);
  let baseUrl = address(row.url);
  let effort: string | undefined;
  let problem: string | undefined;
  if (kind === "codex") {
    const tables = tomlTables(typeof row.config === "string" ? row.config : "");
    const top = tables.get("")!;
    const profile = top.has("profile") ? tables.get(`profiles.${top.get("profile")}`) : undefined;
    const pick = (key: string) => profile?.get(key) ?? top.get(key);
    const provider = tables.get(`model_providers.${pick("model_provider") ?? "openai"}`);
    baseUrl = address(provider?.get("base_url") ?? pick("openai_base_url"));
    model = modelName(pick("model"));
    const level = pick("model_reasoning_effort");
    if (level && /^(none|minimal|low|medium|high|xhigh|max)$/.test(level)) effort = level;
    if ((provider?.get("wire_api") ?? "responses") !== "responses") problem = "仅支持 Responses 接口";
  }
  const smallModel = kind === "claude" ? modelName(row.small) : null;
  if (!baseUrl) problem = "需要单独的第三方 HTTPS 地址";
  if (!row.field) problem = "没有可导入的 API Key";
  if (!label) problem = "请先在 CC Switch 修改名称";
  if (registry.alreadyImported(ref)) problem = "已导入";
  // CC Switch names need not be unique across apps. Show the final AMO name before confirmation.
  if (!problem) {
    for (let n = 2; taken.has(label); n++) {
      const suffix = `（${n}）`;
      label = original.slice(0, 40 - suffix.length) + suffix;
    }
    taken.add(label);
  }
  const suggestions = kind === "claude" ? [...new Set([row.opus, row.sonnet, row.small].map(modelName).filter((id): id is string => !!id && id !== model))] : [];
  const id = hash(ref, label, baseUrl, model, smallModel, suggestions, effort, row.field);
  const preview: SwitchCandidate = { id, kind, label: label || "未命名", baseUrl, model, ...(suggestions.length ? { suggestions } : {}), current: !!row.is_current, ...(problem ? { problem } : {}) };
  return { preview, ref, smallModel, effort, sourceId: row.id, field: row.field };
}

function readSwitch<T>(file: string, registry: ChannelRegistry, fn: (db: DatabaseSync, rows: ReturnType<typeof candidate>[]) => T): T {
  if (!existsSync(file)) throw new ChannelError("not_found", "未找到本机 CC Switch 数据库，可手动添加第三方 API。");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1500; BEGIN");
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='providers'").get()) throw new Error();
    const taken = new Set(registry.profiles.map((p) => p.label));
    const rows = (db.prepare(metadata).all() as Row[]).map((row) => candidate(row, registry, taken));
    return fn(db, rows);
  } catch (err) {
    if (err instanceof ChannelError) throw err;
    throw new ChannelError("read_only", "无法读取 CC Switch 的供应商。请确认使用的是本机 4.x 数据库，稍后再试。");
  } finally {
    db?.close();
  }
}

export function previewSwitch(file: string, registry: ChannelRegistry): SwitchCandidate[] {
  return readSwitch(file, registry, (_db, rows) => rows.map((r) => r.preview));
}

type Candidate = ReturnType<typeof candidate>;

function checked(rows: Candidate[], id: unknown): Candidate {
  const item = rows.find((r) => r.preview.id === id);
  if (!item || item.preview.problem || !item.field) throw new ChannelError("conflict", "渠道已更改或已导入，请刷新预览后重试。");
  return item;
}

/** Resolve a single selected key against the same read-only snapshot as its verified destination. */
function source(db: DatabaseSync, { preview: { kind, baseUrl }, field, sourceId }: Candidate) {
  const raw = db.prepare("SELECT json_extract(settings_config, ?) AS value FROM providers WHERE app_type=? AND id=?").get(field, kind, sourceId)?.value;
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key || /\s|\$\{|\*{3}|^(?:proxy_managed|PROXY|placeholder|null|undefined|sk-ant-oat|eyJ[^.]+\.)/i.test(key)) throw new ChannelError("bad_request", "无可用的独立 API Key，请手动添加");
  return { kind, baseUrl, key, claudeAuth: field === "$.env.ANTHROPIC_API_KEY" ? "x-api-key" : "bearer" } satisfies ModelSource;
}

/** Host only. Close the DB before making the request. No address or authentication override from the renderer. */
export function switchModelSource(file: string, registry: ChannelRegistry, id: unknown): ModelSource {
  return readSwitch(file, registry, (db, rows) => source(db, checked(rows, id)));
}

export function importSwitch(file: string, registry: ChannelRegistry, ids: unknown, models?: unknown): SwitchImportResult {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !/^[\da-f]{64}$/.test(id))) throw new ChannelError("bad_request", "请先勾选要导入的渠道");
  if (models !== undefined && (!models || typeof models !== "object" || Array.isArray(models))) throw new ChannelError("bad_request", "请选择各渠道的型号");
  return readSwitch(file, registry, (db, rows) => {
    const picked = [...new Set(ids)].map((id) => {
      const item = checked(rows, id);
      const names = selectedModels(models === undefined ? [item.preview.model] : (models as Record<string, unknown>)[id]);
      return { item, names };
    });
    const result: SwitchImportResult = { added: [], failed: [] };
    for (const { item, names } of picked) {
      const { preview: { label, model }, smallModel, ref, effort } = item;
      try {
        const quick = models === undefined || (smallModel && names.includes(smallModel)) ? smallModel : null;
        const channel = registry.create({ ...source(db, item), label, model, models: names, smallModel: quick }, { ref, effort });
        result.added.push({ id: channel.id, label });
      } catch (err) {
        result.failed.push({ label, reason: err instanceof ChannelError ? err.message : "导入失败，请检查系统凭据存储权限后重试" });
      }
    }
    return result;
  });
}
