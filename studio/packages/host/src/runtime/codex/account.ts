import type { AccountUsage, codex, ModelOption, ModelProfile, TurnRetry, UsageResetCredit } from "@amo-studio/protocol";

// What a Codex app-server says about the account and its models (stage 16 split out of codex-runtime.ts): models and
// their fast tier, the quota, skills, /code-review targets and why a turn retries.

/** The fields of a `model/list` entry the runtime reads. */
export interface CodexModel {
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: Array<{ reasoningEffort: string }>;
  defaultReasoningEffort: string;
  inputModalities?: codex.InputModality[];
  isDefault: boolean;
  /** Speed tiers beyond standard (codex-cli 0.162: GPT models list `{ id: "priority", name: "Fast", … }`). */
  serviceTiers?: Array<{ id: string; name: string; description: string }> | null;
}

/** Standard speed, as Codex names it (`service_tier = "default"`). */
export const STANDARD_TIER = "default";

/** A model's fast tier: the one named or with id "fast" (Codex calls it "priority" with the name "Fast"). */
export function fastTier(tiers: CodexModel["serviceTiers"]): ModelOption["fast"] | undefined {
  const t = (tiers ?? []).find((x) => /^fast$/i.test(x.name) || /^fast$/i.test(x.id));
  return t ? { tier: t.id, ...(t.description ? { description: t.description } : {}) } : undefined;
}

export function toModelOption(m: CodexModel, profile: ModelProfile): ModelOption {
  const fast = fastTier(m.serviceTiers);
  return {
    id: m.model,
    label: m.displayName || m.model,
    ...(m.inputModalities?.length ? { acceptsImages: m.inputModalities.includes("image") } : {}),
    ...(m.description ? { description: m.description } : {}),
    efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
    defaultEffort: m.model === profile.model && profile.reasoningEffort ? profile.reasoningEffort : m.defaultReasoningEffort,
    ...((profile.model ? m.model === profile.model : m.isDefault) ? { isDefault: true } : {}),
    ...(fast ? { fast } : {}),
  };
}

/** A relay can list a reasoning model with just `none`, or no capabilities at all. Keep real CLI
 * choices (including a restricted list) intact. The fallback is a set of request options, not a
 * promise that a particular upstream subscription supports every level. */
function relayEfforts(m: ModelOption, profile: ModelProfile): ModelOption {
  if (m.efforts.some((e) => e !== "none")) return m;
  const gpt = /(?:^|\/)gpt-([56])(?:\.\d+)?(?:-(?:astra|sol|terra|luna|codex|mini|nano|fast|latest|\d{4}-\d{2}-\d{2}))*$/i.exec(m.id);
  if (!gpt) return m;
  const efforts = [...(m.efforts.includes("none") || m.defaultEffort === "none" ? ["none"] : []), "low", "medium", "high", "xhigh"];
  if (gpt[1] === "6") efforts.push("max");
  const preferred = m.id === profile.model ? profile.reasoningEffort : undefined;
  if (preferred === "minimal" && !efforts.includes(preferred)) efforts.splice(efforts.indexOf("low"), 0, preferred);
  return { ...m, efforts, ...(preferred && efforts.includes(preferred) ? { defaultEffort: preferred } : {}) };
}

/** Apply the selection after the CLI cache, so editing an allowlist never requires restarting Codex. */
export function codexPickerModels(catalog: ModelOption[], profile: ModelProfile): ModelOption[] {
  const custom = (id: string): ModelOption => ({ id, label: id, efforts: [], ...(id === profile.model ? { isDefault: true } : {}) });
  let models = catalog;
  if (profile.selectedModels?.length) {
    const byId = new Map(catalog.map((m) => [m.id, m]));
    models = profile.selectedModels.map((id) => byId.get(id) ?? custom(id));
  } else if (profile.model && !catalog.some((m) => m.id === profile.model)) {
    models = [custom(profile.model), ...catalog];
  }
  return profile.custom ? models.map((m) => relayEfforts(m, profile)) : models;
}

/** A skill as skills/list describes it (the fields the runtime reads). */
export interface CodexSkill {
  name: string;
  description: string;
  shortDescription?: string;
  path: string;
  enabled?: boolean;
}

/** `/code-review` arguments: nothing (uncommitted changes), `base <branch>`, `commit <sha>`, or review instructions. */
export function reviewTarget(args: string): codex.v2.ReviewTarget {
  const text = args.trim();
  const base = /^base\s+(\S+)$/i.exec(text);
  if (base) return { type: "baseBranch", branch: base[1]! };
  const commit = /^commit\s+([0-9a-f]{4,40})$/i.exec(text);
  if (commit) return { type: "commit", sha: commit[1]!, title: null };
  return text ? { type: "custom", instructions: text } : { type: "uncommittedChanges" };
}

export interface CodexTurnError {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: string | null;
}

const RETRY_REASONS: Record<string, string> = {
  responseStreamDisconnected: "连接中断",
  responseStreamConnectionFailed: "连接失败",
  httpConnectionFailed: "连接失败",
  serverOverloaded: "服务繁忙",
  rateLimitExceeded: "触发限流",
  internalServerError: "服务出错",
};

/** An `error` with willRetry: "Reconnecting... 2/5" and why. */
export function codexRetry(error: CodexTurnError): TurnRetry {
  const m = /(\d+)\s*\/\s*(\d+)/.exec(error.message);
  const info = error.codexErrorInfo;
  const code = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : undefined;
  const reason = (code && RETRY_REASONS[code]) || firstLineOf(error.additionalDetails || error.message);
  return { attempt: m ? Number(m[1]) : 1, ...(m ? { max: Number(m[2]) } : {}), reason };
}

export const firstLineOf = (text: string) => text.split(/\r?\n/)[0]!.trim().slice(0, 200);

export type CodexRateWindow = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null } | null;

/** The count is independent of the (possibly capped) detail list. The generated bigint arrives as a JSON number. */
export function resetCreditCount(summary: codex.v2.RateLimitResetCreditsSummary | null): number | undefined {
  if (summary?.availableCount == null) return undefined;
  const count = Number(summary.availableCount);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function availableResets(summary: codex.v2.RateLimitResetCreditsSummary | null): UsageResetCredit[] | null {
  if (!summary?.credits) return null;
  const now = Date.now();
  return summary.credits
    .filter((c) => c.id && c.status === "available" && c.resetType === "codexRateLimits" && (c.expiresAt === null || c.expiresAt * 1000 > now))
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
    .map(({ id, title, description, grantedAt, expiresAt }) => ({
      id, title, description, grantedAt: new Date(grantedAt * 1000).toISOString(), expiresAt: expiresAt === null ? null : new Date(expiresAt * 1000).toISOString(),
    }));
}

const windowLabel = (mins: number | null) =>
  mins === null ? "额度" : mins === 300 ? "5 小时" : mins === 10080 ? "每周" : mins === 1440 ? "每天" : mins % 60 === 0 ? `${mins / 60} 小时` : `${mins} 分钟`;

/** A Codex rate-limit snapshot as the windows Studio shows (resetsAt comes in epoch seconds). */
export function codexUsage(profile: ModelProfile, limits: { primary: CodexRateWindow; secondary: CodexRateWindow }, count?: number): AccountUsage {
  const windows = [limits.primary, limits.secondary]
    .filter((w): w is NonNullable<CodexRateWindow> => !!w)
    .map((w) => ({ label: windowLabel(w.windowDurationMins), usedPercent: w.usedPercent, resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null }));
  return { profileId: profile.id, label: profile.label, windows, ...(count !== undefined ? { resetCreditCount: count } : {}), note: windows.length ? null : "这个账号没有用量限制", updatedAt: new Date().toISOString() };
}

/** The quota read failed because the ChatGPT login's access token ran out (问题 #18: `401 Unauthorized … token_expired`). */
export function isTokenExpired(err: unknown): boolean {
  const message = String((err as Error | undefined)?.message ?? err);
  return /token_expired|token has expired/i.test(message) || (/\b401\b/.test(message) && /unauthori[sz]ed/i.test(message));
}
