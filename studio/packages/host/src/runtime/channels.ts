import { randomBytes } from "node:crypto";
import { CODEX_ROUTE_TIMEOUT_SECONDS, type CodexRoute } from "@amo-studio/protocol";
import { CodexRouter } from "./codex/router.js";
import { AMO_CHANNEL_KEYS, CHANNEL_MODELS_MAX, type BalanceConfig, type BalanceTemplate, type ChannelInput, type ChannelKind, type ModelChannel, type ModelOption, type ModelProfile } from "@amo-studio/protocol";
import type { ClaudeProviderDef } from "./claude/claude-env.js";
import { CLAUDE_BUILTIN_MODELS, CLAUDE_EFFORTS } from "./choices.js";
import { tooLongForCredential, type CredentialReader, type CredentialStore } from "./credentials.js";
import { useBundledCodexModels, type CodexProviderDef } from "./profiles.js";
import type { DshProviderDef } from "./dsh/dsh-runtime.js";
import { DSH_ACCOUNT_ORIGIN, DSH_IMAGE_MODELS, dshAccountFile, readDshAuth } from "./dsh/install.js";

// The model profiles as the Host runs them (设置 → 模型, 2026-10-15): the built-in ones, then the person's own channels
// — a third-party Claude endpoint run by Claude Code, a third-party Codex endpoint (Responses API) run by Codex, or a
// third-party DeepSeek endpoint (Anthropic Messages) run by DSH (2026-10-19) —
// each with a flag that leaves it out of the pickers. `profiles` and the provider tables are the very objects every
// runtime was given, changed in place, so a new channel is usable at once without restarting anything.
//
// Channel keys are Studio's own Credential Manager entries (`channel-<id>`, and `channel-<id>-access` for New API's
// 系统访问令牌); a channel can instead reuse an old AMO key (only DXX), which is then only read.

export const CHANNELS_KEY = "modelChannels";
export const HIDDEN_PROFILES_KEY = "hiddenProfiles";

interface StoredChannel {
  route?: CodexRoute;
  routeTimeoutSet?: boolean;
  /** One-way import identity only: not a link to a live config or credential. */
  switchRef?: string;
  reasoningEffort?: string;
  id: string;
  kind: ChannelKind;
  label: string;
  baseUrl: string;
  model: string | null;
  /** Absent on older GPT/Claude channels until the user chooses a list. */
  models?: string[];
  /** DSH: which of them take pictures, once the person said so (2026-11-11); absent = DSH_IMAGE_MODELS among them. */
  imageModels?: string[];
  smallModel?: string | null;
  claudeAuth?: "bearer" | "x-api-key";
  keyFrom: string | null;
  balance: BalanceConfig | null;
  createdAt: string;
}

interface Kv {
  getKv(key: string): { value: string } | undefined;
  setKv(key: string, value: string): unknown;
}

export class ChannelError extends Error {
  constructor(
    readonly code: "bad_request" | "not_found" | "conflict" | "read_only",
    message: string,
  ) {
    super(message);
  }
}

const TEMPLATES: BalanceTemplate[] = ["general", "newapi", "sub2api", "openai", "deepseek", "custom"];
const keyId = (id: string) => `channel-${id.slice(3)}`;
const accessId = (id: string) => `channel-${id.slice(3)}-access`;
const codexProviderId = (id: string) => `amo-${id}`;
const isChannelId = (id: string) => /^ch-[0-9a-f]{8}$/.test(id);

function text(value: unknown, what: string, max: number, required = true): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (required && !v) throw new ChannelError("bad_request", `${what}不能为空`);
  if (v.length > max) throw new ChannelError("bad_request", `${what}最多 ${max} 个字`);
  return v;
}

function httpUrl(value: unknown, what: string): string {
  const v = text(value, what, 300);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ChannelError("bad_request", `${what}不是一个网址`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ChannelError("bad_request", `${what}要以 http:// 或 https:// 开头`);
  return v.replace(/\/+$/, "");
}

/** Discovery and DSH launches use the same route constraints, including for older saved channels. */
export function validateModelUrl(base: string): void {
  const parsed = URL.canParse(base) ? new URL(base) : null;
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || /[?#\\\s]/.test(base)) throw new ChannelError("bad_request", "请检查渠道网址，不能包含账号、密码或查询参数");
  if (parsed.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) throw new ChannelError("bad_request", "请使用 HTTPS 或本机地址");
}

/** The DeepSeek balance template is hard-wired to the official API, not to the channel's relay. */
export function validateDshBalance(baseUrl: string, config: BalanceConfig | null): void {
  if (!config) return;
  if (config.template === "deepseek" || config.template === "deepseek-account") throw new ChannelError("bad_request", "第三方渠道不能用 DeepSeek 官方余额接口");
  if (config.url) {
    const url = config.url.replaceAll("{{baseUrl}}", baseUrl).replaceAll("{{apiKey}}", "key");
    if (!URL.canParse(url) || new URL(url).origin !== new URL(baseUrl).origin) throw new ChannelError("bad_request", "余额查询地址必须与 DeepSeek 渠道同源");
  }
}

/** A model id: one word, no spaces. */
function modelId(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  const v = text(value, what, 100, false);
  if (/\s/.test(v)) throw new ChannelError("bad_request", `${what}不能有空格`);
  return v || null;
}

/** Which of a DSH channel's names take pictures: what the person ticked, else the ones DSH's own catalog says. */
function channelImageModels(c: StoredChannel): string[] {
  const models = c.models ?? [];
  return c.imageModels ? c.imageModels.filter((m) => models.includes(m)) : models.filter((m) => DSH_IMAGE_MODELS.has(m));
}

/** The names of a DSH channel that take pictures, as sent: only the channel's own names count. */
function imageList(value: unknown, models: readonly string[]): string[] {
  return modelList(value).filter((m) => models.includes(m));
}

/** A channel's model names: one word each, no repeats; [] when none. */
export function modelList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new ChannelError("bad_request", "models 要是一组模型名");
  const out: string[] = [];
  for (const v of value) {
    const m = modelId(v, "模型名");
    if (m && !out.includes(m)) out.push(m);
  }
  if (out.length > CHANNEL_MODELS_MAX) throw new ChannelError("bad_request", `模型最多 ${CHANNEL_MODELS_MAX} 个`);
  return out;
}

/** Never interpret an empty selection as permission to show the whole CLI catalog. */
export function selectedModels(value: unknown): string[] {
  const names = modelList(value);
  if (!names.length) throw new ChannelError("bad_request", "请至少选择一个型号");
  if (names.some((m) => /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(m))) throw new ChannelError("bad_request", "型号含有无效字符");
  return names;
}

function setModels(c: StoredChannel, value: unknown): void {
  c.models = selectedModels(value);
  if (!c.model || !c.models.includes(c.model)) c.model = c.models[0]!;
}

function launchModelsChanged(before: StoredChannel, after: StoredChannel): boolean {
  return before.model !== after.model || (after.kind === "codex" && useBundledCodexModels(before.model, before.models) !== useBundledCodexModels(after.model, after.models));
}

/** DSH's id of a model on its DeepSeek route (`deepseek-official/<name>`); the name itself may hold a "/". */
export const dshRouteModel = (name: string) => (name.startsWith("deepseek-official/") ? name : `deepseek-official/${name}`);

function secret(value: unknown, what: string): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (v.length > 8192 || /\s/.test(v)) throw new ChannelError("bad_request", `这不像一个${what}：应是一整串不含空格和换行的字符`);
  // Before anything is saved: a token too long for the store would fail after the key was already in (R5-11).
  const long = tooLongForCredential(v, what);
  if (long) throw new ChannelError("bad_request", long);
  return v;
}

export function balanceConfig(value: unknown): BalanceConfig | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") throw new ChannelError("bad_request", "balance must be an object or null");
  const o = value as Record<string, unknown>;
  const template = o.template as BalanceTemplate;
  if (!TEMPLATES.includes(template)) throw new ChannelError("bad_request", `余额查询方式只能是 ${TEMPLATES.join("、")}`);
  const out: BalanceConfig = { template };
  const url = typeof o.url === "string" ? o.url.trim() : "";
  if (url) {
    // A custom address may carry {{baseUrl}}; check it with the placeholder filled.
    if (template === "custom") httpUrl(url.replaceAll("{{baseUrl}}", "https://x").replaceAll("{{apiKey}}", "k"), "查询地址");
    else httpUrl(url, "查询网址");
    out.url = url.slice(0, 300);
  }
  if (template === "custom" && !url) throw new ChannelError("bad_request", "自定义查询需要填查询地址");
  if (template === "newapi") {
    const userId = text(o.userId, "用户 ID", 40, false);
    if (userId) out.userId = userId;
  }
  if (template === "custom") {
    for (const k of ["remainingPath", "usedPath", "totalPath"] as const) {
      const p = text(o[k], "JSON 位置", 120, false);
      if (p) out[k] = p;
    }
    if (!out.remainingPath && !out.usedPath && !out.totalPath) throw new ChannelError("bad_request", "自定义查询至少要填一个数字的位置（剩余、已用或总额）");
    const d = typeof o.divisor === "number" ? o.divisor : Number(o.divisor);
    if (o.divisor !== undefined && o.divisor !== "" && (!Number.isFinite(d) || d <= 0)) throw new ChannelError("bad_request", "除数要是大于 0 的数");
    if (Number.isFinite(d) && d > 0 && d !== 1) out.divisor = d;
    const unit = text(o.unit, "单位", 10, false);
    if (unit) out.unit = unit;
  }
  return out;
}

export interface ChannelRegistryOptions {
  kv: Kv;
  credentials: CredentialReader | CredentialStore;
  builtins: readonly ModelProfile[];
  codexProviders: Record<string, CodexProviderDef>;
  claudeProviders: Record<string, ClaudeProviderDef>;
  /** DSH's third-party DeepSeek addresses, by channel id (2026-10-19). */
  dshProviders?: Record<string, DshProviderDef>;
  /** Balance queries of built-in profiles (DeepSeek's own endpoint). */
  builtinBalance?: Record<string, { baseUrl: string; config: BalanceConfig }>;
  /** The DSH desktop app's credentials file (tests); default the person's own (DSH_HOME, else ~/.dsh). */
  dshAccountFile?: string;
  /** Why a profile cannot start sessions now (DSH with no clone set up, Claude with no Claude Code), or undefined. */
  unavailable?: (profile: ModelProfile) => string | undefined;
}

export class ChannelRegistry {
  readonly router: CodexRouter;

  private configureRoute(c: StoredChannel, route: CodexRoute, channels = this.stored()) {
    if (c.kind !== "codex" || !route || !Array.isArray(route.members) || route.members.length < 2 || new Set(route.members).size !== route.members.length)
      throw new ChannelError("bad_request", "请选择至少两个不同的 Codex 渠道");
    if (typeof route.failover !== "boolean" || !Number.isInteger(route.timeoutSeconds) || route.timeoutSeconds < 5 || route.timeoutSeconds > 300)
      throw new ChannelError("bad_request", "首响超时应为 5 到 300 秒的整数");
    let common: string[] | undefined;
    for (const id of route.members) {
      const member = channels.find((x) => x.id === id);
      if (!member || member.route || member.kind !== "codex") throw new ChannelError("bad_request", "路由只能使用第三方 Codex 直连渠道");
      const models = member.models ?? (member.model ? [member.model] : []);
      if (models.length) common = common ? common.filter((m) => models.includes(m)) : models;
    }
    if (common && !common.length) throw new ChannelError("conflict", `「${c.label}」的渠道没有共同型号，请先调整路由成员或型号`);
    c.models = common;
    c.model = common?.[0] ?? null;
    c.route = { members: [...route.members], failover: route.failover, timeoutSeconds: route.timeoutSeconds };
    c.routeTimeoutSet = true;
  }
  /** Every profile, built in first; the same array for the Host's whole life. */
  readonly profiles: ModelProfile[] = [];

  constructor(private readonly options: ChannelRegistryOptions) {
    this.router = new CodexRouter(
      (id) => this.stored().find((c) => c.id === id)?.route,
      (id) => {
        const c = this.stored().find((x) => x.id === id);
        return c?.kind === "codex" && !c.route ? { baseUrl: c.baseUrl, key: this.keyOf(c) } : undefined;
      },
      Date.now, options.kv,
    );
    this.rebuild();
  }

  get codexProviders(): Record<string, CodexProviderDef> {
    return this.options.codexProviders;
  }
  get claudeProviders(): Record<string, ClaudeProviderDef> {
    return this.options.claudeProviders;
  }
  get dshProviders(): Record<string, DshProviderDef> {
    return (this.options.dshProviders ??= {});
  }

  list(): ModelChannel[] {
    return this.stored().map((c) => this.view(c));
  }

  /** Consent to forward history covers these sites, including every possible route member. No credential reads. */
  destination(id: string) {
    const channels = this.stored();
    const channel = channels.find((c) => c.id === id);
    if (!channel) return null;
    const members = channel.route?.members ?? [id];
    const sites = (channel.route?.failover ? members : members.slice(0, 1)).map((member) => {
      const c = channels.find((x) => x.id === member);
      if (!c || c.route || !c.baseUrl) throw new ChannelError("conflict", "渠道地址不可用，请先检查渠道设置");
      return { id: c.id, label: c.label, baseUrl: c.baseUrl };
    });
    return { sites, failover: channel.route?.failover };
  }

  routeStatus(id: string) {
    const route = this.require(id).route;
    return route ? this.router.status(id, route) : [];
  }

  get(id: string): ModelChannel {
    return this.view(this.require(id));
  }

  isChannel(profileId: string): boolean {
    return this.stored().some((c) => c.id === profileId);
  }

  alreadyImported(ref: string): boolean {
    return this.stored().some((c) => c.switchRef === ref);
  }

  create(input: ChannelInput, imported?: { ref: string; effort?: string }): ModelChannel {
    const switchRef = imported?.ref;
    const kind = input.kind;
    if (kind !== "claude" && kind !== "codex" && kind !== "dsh") throw new ChannelError("bad_request", "渠道类型只能是 claude、codex 或 dsh");
    if (switchRef && this.alreadyImported(switchRef)) throw new ChannelError("conflict", "已导入，不会覆盖现有配置");
    let id: string;
    do id = `ch-${randomBytes(4).toString("hex")}`;
    while (this.profiles.some((p) => p.id === id));
    const channel: StoredChannel = {
      id,
      ...(switchRef ? { switchRef, reasoningEffort: imported?.effort } : {}),
      kind,
      label: text(input.label, "名字", 40),
      baseUrl: input.route ? "" : httpUrl(input.baseUrl, "网址"),
      model: modelId(input.model, "模型"),
      keyFrom: null,
      balance: balanceConfig(input.balance),
      createdAt: new Date().toISOString(),
    };
    if (input.route !== undefined) {
      this.checkLabel(channel.label, id);
      this.configureRoute(channel, input.route);
      channel.balance = null;
      this.save([...this.stored(), channel]);
      return this.view(channel);
    }
    if (kind === "claude") {
      channel.smallModel = modelId(input.smallModel, "快速模型");
      channel.claudeAuth = input.claudeAuth === "x-api-key" ? "x-api-key" : "bearer";
    }
    if (kind === "dsh") {
      validateModelUrl(channel.baseUrl);
      validateDshBalance(channel.baseUrl, channel.balance);
      if (!secret(input.key, "Key")) throw new ChannelError("bad_request", "请为 DeepSeek 渠道单独填写 Key");
      channel.models = selectedModels(input.models ?? (channel.model ? [channel.model] : []));
      if (channel.model && !channel.models.includes(channel.model)) channel.model = null;
      if (input.imageModels !== undefined) channel.imageModels = imageList(input.imageModels, channel.models);
    } else if (input.models !== undefined) setModels(channel, input.models);
    this.checkLabel(channel.label, id);
    if (switchRef) {
      const store = this.writable();
      const vault = process.platform === "darwin" ? "macOS 钥匙串" : "Windows 凭据管理器";
      if (!store || !input.key) throw new ChannelError("read_only", `未能保存到${vault}`);
      const key = keyId(id);
      if (store.read(key)) throw new ChannelError("conflict", "凭据名称冲突，请重试");
      const previous = this.stored();
      try {
        this.applySecrets(channel, input);
        if ((store.readStored ? store.readStored(key) : store.read(key)) !== input.key) throw new ChannelError("read_only", `${vault}校验失败`);
        this.save([...previous, channel]);
      } catch (err) {
        try {
          if (this.isChannel(id)) this.save(previous);
        } finally {
          store.remove(key);
        }
        throw err;
      }
    } else {
      this.applySecrets(channel, input);
      this.save([...this.stored(), channel]);
    }
    return this.view(channel);
  }

  update(id: string, input: ChannelInput): { channel: ModelChannel; routingChanged: boolean; routesToRestart: string[] } {
    const before = this.require(id);
    const c: StoredChannel = { ...before };
    if (input.kind !== undefined && input.kind !== c.kind) throw new ChannelError("bad_request", "渠道类型建好后不能改；新建一个渠道");
    if (input.label !== undefined) c.label = text(input.label, "名字", 40);
    if (c.route) {
      this.checkLabel(c.label, id);
      this.configureRoute(c, input.route ?? c.route);
      this.save(this.stored().map((x) => x.id === id ? c : x));
      for (const member of before.route!.members) {
        if (!c.route.members.includes(member) || before.route!.failover !== c.route.failover || member === input.resetMember) this.router.reset(id, member);
      }
      return { channel: this.view(c), routingChanged: launchModelsChanged(before, c), routesToRestart: [] };
    }
    if (input.route !== undefined) throw new ChannelError("bad_request", "直连渠道不能改为路由组");
    if (input.baseUrl !== undefined) c.baseUrl = httpUrl(input.baseUrl, "网址");
    if (input.model !== undefined) c.model = modelId(input.model, "模型");
    if (c.kind === "claude") {
      if (input.smallModel !== undefined) c.smallModel = modelId(input.smallModel, "快速模型");
      if (input.claudeAuth !== undefined) c.claudeAuth = input.claudeAuth === "x-api-key" ? "x-api-key" : "bearer";
    }
    if (c.kind === "dsh") {
      validateModelUrl(c.baseUrl);
      if (c.baseUrl !== before.baseUrl && !secret(input.key, "Key")) throw new ChannelError("bad_request", "网址已更改，请重新填写 Key");
      if (input.models !== undefined) {
        // Legacy Windows channels without a list use DSH's catalog until the person chooses individual names.
        c.models = !before.models?.length && Array.isArray(input.models) && !input.models.length ? [] : selectedModels(input.models);
        if (c.models.length && c.model && !c.models.includes(c.model)) c.model = null;
        if (c.imageModels) {
          const previous = new Set(channelImageModels(before));
          c.imageModels = c.models.filter((m) => before.models?.includes(m) ? previous.has(m) : DSH_IMAGE_MODELS.has(m));
        }
      }
    }
    if (c.kind !== "dsh" && (input.models !== undefined || c.models)) setModels(c, input.models === undefined ? c.models : input.models);
    if (c.kind === "dsh" && input.imageModels !== undefined) c.imageModels = imageList(input.imageModels, c.models ?? []);
    if (input.balance !== undefined) c.balance = balanceConfig(input.balance);
    if (c.kind === "dsh") {
      validateDshBalance(c.baseUrl, c.balance);
      // Even if balance checking is off now, never reuse the old site's New API token later.
      if (c.baseUrl !== before.baseUrl && !input.accessToken) input = { ...input, accessToken: "" };
    }
    this.checkLabel(c.label, id);
    const keyBefore = this.keyOf(before);
    const channels = this.stored().map((x) => x.id === id ? c : x);
    const groups = channels.filter((x) => x.route?.members.includes(id));
    const routesToRestart: string[] = [];
    for (const group of groups) {
      const previous = { ...group };
      this.configureRoute(group, group.route!, channels);
      if (launchModelsChanged(previous, group)) routesToRestart.push(group.id);
    }
    this.applySecrets(c, input);
    this.save(channels);
    const endpointChanged = c.baseUrl !== before.baseUrl || c.keyFrom !== before.keyFrom || this.keyOf(c) !== keyBefore;
    if (endpointChanged) for (const group of groups) this.router.reset(group.id, id);
    const routingChanged = endpointChanged || launchModelsChanged(before, c) || (c.kind === "dsh" && String(c.models ?? []) !== String(before.models ?? [])) || c.label !== before.label;
    return { channel: this.view(c), routingChanged, routesToRestart };
  }

  /** Removes the channel and its own saved keys; the caller checks no session uses it. */
  remove(id: string): void {
    const c = this.require(id);
    const group = this.stored().find((x) => x.route?.members.includes(id));
    if (group) throw new ChannelError("conflict", `请先从路由组「${group.label}」移除此渠道`);
    const store = this.writable();
    if (store) {
      store.remove(keyId(c.id));
      store.remove(accessId(c.id));
    }
    this.save(this.stored().filter((x) => x.id !== id));
    if (c.route) this.router.forget(id);
  }

  setHidden(profileId: string, hidden: boolean): void {
    if (!this.profiles.some((p) => p.id === profileId)) throw new ChannelError("not_found", `profile ${profileId} not found`);
    const set = new Set(this.hidden());
    if (hidden) {
      const visible = this.profiles.filter((p) => !set.has(p.id) && p.id !== profileId);
      if (!visible.length) throw new ChannelError("conflict", "至少要留一个渠道在模型选择里");
      set.add(profileId);
    } else set.delete(profileId);
    this.options.kv.setKv(HIDDEN_PROFILES_KEY, JSON.stringify([...set]));
    this.rebuild();
  }

  /** What a balance query of this profile needs, or null when it has none. */
  balanceOf(profileId: string): { baseUrl: string; config: BalanceConfig; key: string | null; accessToken: string | null; accountFile?: string; sameOrigin?: boolean } | null {
    const c = this.stored().find((x) => x.id === profileId);
    if (c?.kind === "dsh" && c.balance) {
      try {
        validateModelUrl(c.baseUrl);
        validateDshBalance(c.baseUrl, c.balance);
      } catch {
        return null;
      }
    }
    if (c) return c.balance ? { baseUrl: c.baseUrl, config: c.balance, key: this.keyOf(c), accessToken: this.read(accessId(c.id)), ...(c.kind === "dsh" ? { sameOrigin: true } : {}) } : null;
    const b = this.options.builtinBalance?.[profileId];
    if (!b) return null;
    const p = this.profiles.find((x) => x.id === profileId);
    const key = p?.credentialId ? this.read(p.credentialId) : null;
    // The built-in DeepSeek asks the way it signs in (2026-11-09, the user: 选了 DS 登录就用 DS 登录的方式去查，选了 API
    // 就用 API 的方式去查): on the DSH desktop app's account, that account's Platform balance; with a key, the API's.
    if (b.config.template === "deepseek" && p?.runtime === "dsh" && readDshAuth(this.options.kv, !!key) === "account")
      return { baseUrl: DSH_ACCOUNT_ORIGIN, config: { template: "deepseek-account" }, key: null, accessToken: null, accountFile: this.options.dshAccountFile ?? dshAccountFile() };
    return { ...b, key, accessToken: null };
  }

  /**
   * 自动命名 (2026-12-01): how to ask the channel one question directly — its API (Anthropic Messages for DeepSeek and
   * Claude channels, Responses for Codex ones), address, key and model (`model`, else the channel's own: DeepSeek its
   * first model, Claude its 快速模型, Codex its model). Null when the channel is gone, has no key or no model.
   */
  directCall(id: string, model: string | null): { api: "messages" | "responses"; baseUrl: string; key: string; model: string; auth: "bearer" | "x-api-key" | "both" } | null {
    const c = this.stored().find((x) => x.id === id);
    if (!c) return null;
    if (c.kind === "dsh") {
      try {
        validateModelUrl(c.baseUrl);
      } catch {
        return null;
      }
    }
    const key = this.keyOf(c);
    const chosen = model ?? (c.kind === "dsh" ? (c.model ?? c.models?.[0] ?? null) : c.kind === "claude" ? (c.smallModel ?? c.model) : c.model);
    if (!key || !chosen) return null;
    if (c.kind === "codex") return { api: "responses", baseUrl: c.baseUrl, key, model: chosen, auth: "bearer" };
    return { api: "messages", baseUrl: c.baseUrl, key, model: chosen, auth: c.kind === "claude" ? (c.claudeAuth ?? "bearer") : "both" };
  }

  /** A saved key may only be used at its own address for discovery. No balance token is needed. */
  modelSource(id: string) {
    const c = this.require(id);
    return { baseUrl: c.baseUrl, kind: c.kind, claudeAuth: c.claudeAuth, key: this.keyOf(c) };
  }

  /** The key and New API token a draft (the dialog's 测试) would use, falling back to what `id` has stored. */
  draftSecrets(id: string | undefined, input: { key?: string; keyFrom?: string | null; accessToken?: string }): { key: string | null; accessToken: string | null } {
    const stored = id ? this.require(id) : null;
    const key = input.key?.trim() || (input.keyFrom ? this.read(this.amoKey(input.keyFrom)) : null) || (stored ? this.keyOf(stored) : null);
    const accessToken = input.accessToken?.trim() || (stored ? this.read(accessId(stored.id)) : null);
    return { key, accessToken };
  }

  // ---- internals ----

  private stored(): StoredChannel[] {
    const raw = this.options.kv.getKv(CHANNELS_KEY)?.value;
    if (!raw) return [];
    try {
      const list = JSON.parse(raw) as unknown;
      if (!Array.isArray(list)) return [];
      const channels = (list as StoredChannel[]).filter((c) => c && isChannelId(c.id) && (c.kind === "claude" || c.kind === "codex" || c.kind === "dsh"));
      // Old dialogs always saved 30, even if the person never touched the field.
      // A newly entered 30 is intentional and must survive subsequent reads.
      for (const c of channels) if (!c.routeTimeoutSet && c.route?.timeoutSeconds === 30) c.route.timeoutSeconds = CODEX_ROUTE_TIMEOUT_SECONDS;
      return channels;
    } catch {
      return [];
    }
  }

  private hidden(): string[] {
    try {
      const list = JSON.parse(this.options.kv.getKv(HIDDEN_PROFILES_KEY)?.value ?? "[]") as unknown;
      return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  private save(list: StoredChannel[]): void {
    this.options.kv.setKv(CHANNELS_KEY, JSON.stringify(list));
    this.rebuild();
  }

  private require(id: string): StoredChannel {
    const c = this.stored().find((x) => x.id === id);
    if (!c) throw new ChannelError("not_found", `渠道 ${id} 不存在`);
    return c;
  }

  private checkLabel(label: string, id: string): void {
    const taken = this.profiles.find((p) => p.id !== id && p.label === label && p.custom);
    if (taken) throw new ChannelError("conflict", `已经有叫「${label}」的渠道`);
  }

  private amoKey(from: string): string {
    if (!AMO_CHANNEL_KEYS.some((k) => k.id === from)) throw new ChannelError("bad_request", `不能沿用 ${from} 这个 Key`);
    return from;
  }

  private writable(): CredentialStore | null {
    const c = this.options.credentials;
    return "write" in c ? c : null;
  }

  private read(credentialId: string): string | null {
    try {
      return this.options.credentials.read(credentialId);
    } catch {
      return null;
    }
  }

  private keyOf(c: StoredChannel): string | null {
    return this.read(c.keyFrom ?? keyId(c.id));
  }

  /** Saves or removes the channel's own key and token, or points it at old AMO's key. */
  private applySecrets(c: StoredChannel, input: ChannelInput): void {
    if (c.kind === "dsh" && input.keyFrom) throw new ChannelError("bad_request", "请为 DeepSeek 渠道单独填写 Key");
    if (input.keyFrom !== undefined) c.keyFrom = input.keyFrom ? this.amoKey(input.keyFrom) : null;
    const key = input.key !== undefined ? secret(input.key, "Key") : undefined;
    const token = input.accessToken !== undefined ? secret(input.accessToken, "令牌") : undefined;
    if (key === undefined && token === undefined) return;
    const store = this.writable();
    if (!store) throw new ChannelError("read_only", "这台电脑上不能保存 Key（系统凭据存储不可用）");
    if (key !== undefined) {
      if (key) {
        store.write(keyId(c.id), key);
        c.keyFrom = null;
      } else store.remove(keyId(c.id));
    }
    if (token !== undefined) {
      if (token) store.write(accessId(c.id), token);
      else store.remove(accessId(c.id));
    }
  }

  private view(c: StoredChannel): ModelChannel {
    return {
      ...(c.route ? { route: c.route, routeStatus: this.router.status(c.id, c.route) } : {}),
      id: c.id,
      kind: c.kind,
      label: c.label,
      baseUrl: c.baseUrl,
      model: c.model,
      ...(c.kind === "claude" ? { smallModel: c.smallModel ?? null, claudeAuth: c.claudeAuth ?? "bearer" } : {}),
      ...(c.kind === "dsh" ? { models: c.models ?? [], imageModels: channelImageModels(c) } : c.models ? { models: c.models } : {}),
      keySaved: !c.route && !!this.keyOf(c),
      keyFrom: c.keyFrom,
      balance: c.balance,
      accessTokenSaved: !!this.read(accessId(c.id)),
      createdAt: c.createdAt,
    };
  }

  /** Recomputes the list after something it depends on changed outside the channels (the DSH clone). */
  refresh(): void {
    this.rebuild();
  }

  /** Rewrites the profile list and the provider tables in place from the built-ins and the stored channels. */
  private rebuild(): void {
    const channels = this.stored();
    const hidden = new Set(this.hidden());
    const { codexProviders, claudeProviders, builtins, builtinBalance } = this.options;
    for (const k of Object.keys(codexProviders)) if (/^amo-ch-/.test(k)) delete codexProviders[k];
    for (const k of Object.keys(claudeProviders)) if (/^ch-/.test(k)) delete claudeProviders[k];
    const dshProviders = this.dshProviders;
    for (const k of Object.keys(dshProviders)) if (/^ch-/.test(k)) delete dshProviders[k];
    const next: ModelProfile[] = builtins.map((p) => ({ ...p, ...(hidden.has(p.id) ? { hidden: true } : {}), ...(builtinBalance?.[p.id] ? { balance: true } : {}) }));
    for (const c of channels) {
      const credentialId = c.keyFrom ?? keyId(c.id);
      const flags = { custom: true, ...(hidden.has(c.id) ? { hidden: true } : {}), ...(c.balance ? { balance: true } : {}), ...(c.kind !== "dsh" && c.models?.length ? { selectedModels: c.models } : {}) };
      if (c.kind === "codex") {
        const provider = codexProviderId(c.id);
        if (c.route) {
          codexProviders[provider] = { name: c.label, baseUrl: "", wireApi: "responses", envKey: `AMO_ROUTE_${c.id.slice(3)}_KEY`, router: this.router };
          next.push({ id: c.id, label: c.label, runtime: "codex", provider, model: c.model, ...flags });
          continue;
        }
        codexProviders[provider] = { name: c.label, baseUrl: c.baseUrl, wireApi: "responses", envKey: `AMO_${c.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY` };
        next.push({ id: c.id, label: c.label, runtime: "codex", provider, model: c.model, ...(c.reasoningEffort ? { reasoningEffort: c.reasoningEffort } : {}), credentialId, ...flags });
      } else if (c.kind === "dsh") {
        // DSH talks to the channel's address with its key. Its models: the site's own names when the channel lists
        // them (DSH gets them as its catalog), else DSH's built-in ones; both as `deepseek-official/<name>`.
        const models = c.models ?? [];
        dshProviders[c.id] = { baseUrl: c.baseUrl, ...(models.length ? { models, imageModels: channelImageModels(c) } : {}) };
        const first = c.model ?? models[0];
        const model = first ? dshRouteModel(first) : null;
        next.push({ id: c.id, label: c.label, runtime: "dsh", provider: c.id, model, credentialId, ...flags, ...(models.length ? { selectedModels: models.map(dshRouteModel) } : {}) });
      } else {
        claudeProviders[c.id] = {
          baseUrl: c.baseUrl,
          ...(c.claudeAuth === "x-api-key" ? { keyEnv: "ANTHROPIC_API_KEY" as const } : {}),
          ...(c.models?.length ? { models: c.models.map((id) => ({ id, label: id, efforts: CLAUDE_EFFORTS })) } : c.model ? { models: channelModels(c.model) } : {}),
          ...(c.smallModel ? { env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: c.smallModel } } : {}),
        };
        next.push({ id: c.id, label: c.label, runtime: "claude", provider: c.id, model: c.model, credentialId, ...flags });
      }
    }
    const marked = next.map((p) => {
      const unavailable = this.options.unavailable?.(p);
      return unavailable ? { ...p, unavailable } : p;
    });
    this.profiles.splice(0, this.profiles.length, ...marked);
  }
}

/** A Claude channel with its own model: that model first, then Claude Code's aliases (a relay usually serves both). */
function channelModels(model: string): ModelOption[] {
  return [{ id: model, label: model, efforts: CLAUDE_EFFORTS }, ...CLAUDE_BUILTIN_MODELS.filter((m) => m.id !== model && m.id !== "default").map(({ isDefault: _, ...m }) => m)];
}
