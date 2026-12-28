import { useEffect, useState } from "react";
import type { ResetCreditOutcome, UsageResetCredit, UsageResetCredits } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";

const results: Record<ResetCreditOutcome, string> = {
  reset: "已使用 1 张重置卡，额度已重置。",
  nothingToReset: "当前没有需要重置的额度，未消耗重置卡。",
  noCredit: "这张卡当前无法使用，没有使用其他卡。",
  alreadyRedeemed: "这张卡已经用过了。",
};

const date = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const format = (iso: string) => date.format(new Date(iso));
const expiry = (card: UsageResetCredit) => card.expiresAt ? `${format(card.expiresAt)} 到期` : "长期有效";

/** Only the count belongs in the footer cache. Open this dialog to get fresh card IDs, dates and current usage. */
export function ResetCreditsDialog({ link, profileId, now, reloadUsage, onClose }: {
  link: HostLink; profileId: string; now: Date; reloadUsage(refresh: boolean): void; onClose(): void;
}) {
  const [data, setData] = useState<UsageResetCredits | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState("");
  const [selected, setSelected] = useState<UsageResetCredit | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [uncertain, setUncertain] = useState(false);

  useEffect(() => {
    let active = true;
    setData(null);
    setReadError("");
    call(link, "GET /api/usage/:id/reset-credits", { id: profileId }).then((next) => {
      if (active) setData(next);
      // The Host just updated its quota cache. Update the footer even if this dialog has closed.
      reloadUsage(false);
    }).catch((err) => {
      if (active) setReadError(err instanceof HostApiError && err.code === "bad_request" ? err.message : "读取重置卡失败，请稍后刷新。");
      if (refresh) reloadUsage(true);
    });
    return () => { active = false; };
  }, [link, profileId, refresh, reloadUsage]);

  async function consume() {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const { outcome } = await call(link, "POST /api/usage/:id/reset-credits/consume", { id: profileId }, { creditId: selected.id });
      if (!Object.hasOwn(results, outcome)) throw new Error("未知的重置结果");
      setMessage(results[outcome]);
    } catch {
      setUncertain(true);
      setMessage("没能确认使用结果，不会自动重试。请刷新并核对额度和卡数。");
    } finally {
      setData(null);
      setSelected(null);
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }

  const count = data?.usage.resetCreditCount;
  const rows = data?.credits ?? [];
  const windows = data?.usage.windows.flatMap((w) => w.usedPercent === null ? [] : [`${w.label} 剩余 ${Math.max(0, 100 - w.usedPercent)}%`]);
  return (
    <Modal portal className="reset-credits" labelledBy="reset-credits-title" busy={busy || !!selected} onClose={onClose}>
      <div className="modal-head">
        <span className="modal-title" id="reset-credits-title">GPT 重置卡</span>
        {count !== undefined && <span className="reset-credits-count">可用 {count} 张</span>}
      </div>
      {!!windows?.length && <span className="settings-hint">{windows.join("　·　")}</span>}
      {message && <span className={uncertain ? "form-error" : "reset-credits-result"} role="status">{message}</span>}
      {readError ? <span className="form-error" role="alert">{readError}</span> : !data ? <span className="settings-hint">正在读取重置卡…</span>
        : count === undefined ? <span className="settings-hint">Codex 暂未提供重置卡信息。</span>
        : count === 0 ? <span className="settings-hint">当前账号没有可用的重置卡。</span>
        : <>
          {rows.map((card) => {
            const expired = !!card.expiresAt && Date.parse(card.expiresAt) <= now.getTime();
            return (
              <div key={card.id} className="reset-credit">
                <div className="reset-credit-info">
                  <b>{card.title || "GPT 额度重置卡"}</b>
                  {card.description && <span className="settings-hint">{card.description}</span>}
                  <span className="reset-credit-dates">{format(card.grantedAt)} 获得　·　{expiry(card)}</span>
                </div>
                <button type="button" className="btn-ghost small primary" disabled={expired || busy || !!selected || uncertain} onClick={() => setSelected(card)}>{expired ? "已过期" : "使用"}</button>
              </div>
            );
          })}
          {rows.length < count && <span className="settings-hint">{rows.length ? `Codex 仅返回了 ${rows.length} 张卡的详情。` : "Codex 只提供了数量，暂时无法选择重置卡。请稍后刷新。"}</span>}
        </>}
      <div className="reset-credits-actions">
        <button type="button" className="link-btn primary" disabled={busy || !!selected || (!data && !readError)} onClick={() => {
          setMessage("");
          setUncertain(false);
          setRefresh((n) => n + 1);
        }}>刷新</button>
        <button type="button" className="btn-ghost small" disabled={busy || !!selected} onClick={onClose}>关闭</button>
      </div>
      {selected && (
        <ConfirmDialog title="使用这张重置卡？" action={busy ? "正在使用…" : "确认使用 1 张"} busy={busy} onCancel={() => setSelected(null)} onConfirm={() => void consume()}>
          <b className="reset-credit-name">{selected.title || "GPT 额度重置卡"} · {expiry(selected)}</b>
          <span>将消耗 1 张卡，立即恢复这张卡覆盖的 GPT 额度。每周额度的重置时间可能改变。</span>
        </ConfirmDialog>
      )}
    </Modal>
  );
}
