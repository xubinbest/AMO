import type { Id } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import type { CliRecord } from "./purging.js";

export { CHANNEL_SWITCHED as SWITCHED } from "@amo-studio/protocol";

/** The current binding stays on sessions. Parked references never move between channels, even on the same CLI. */
export interface SessionChannels {
  parked: (CliRecord & { seen: number; permission?: string; destination: string })[];
  /** Replaced native records (e.g. a new DSH sandbox) still follow the session at final deletion. */
  retired: CliRecord[];
  /** Set until the first human message succeeds. A switch away before then must not advance seen. */
  pending?: { history: string; seen: number; fresh: boolean; destination: string };
}

const channelKey = (id: Id) => `session-channels:${id}`;

export function sessionChannels(store: Store, id: Id): SessionChannels {
  const raw = store.getKv(channelKey(id))?.value;
  return raw ? JSON.parse(raw) as SessionChannels : { parked: [], retired: [] };
}

export function saveSessionChannels(store: Store, id: Id, state: SessionChannels): void {
  store.setKv(channelKey(id), JSON.stringify(state));
}
