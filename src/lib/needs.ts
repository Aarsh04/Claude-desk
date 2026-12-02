import { classify, sessionTitle, type CcSession } from "./sessions";

/** One thing waiting on the user, in the "Needs you" inbox. */
export type NeedItem =
  | { kind: "blocked"; key: string; since: number; title: string; session: CcSession }
  | { kind: "reply"; key: string; since: number; title: string; session: CcSession }
  | { kind: "chat"; key: string; since: number; title: string; chatId: string; detail: string; approval: boolean };

export interface LiveChatNeed {
  chatId: string;
  title: string;
  since: number;
  detail: string;
  approval: boolean;
}

/** Everything waiting on the user, oldest-waiting first. Approvals sort ahead of finished replies at equal age. */
export function buildNeeds(sessions: CcSession[], chats: LiveChatNeed[], now: number): NeedItem[] {
  const items: NeedItem[] = [];
  for (const s of sessions) {
    const st = classify(s, now);
    if (st === "blocked" || st === "reply") items.push({ kind: st, key: `cc:${s.id}`, since: s.modifiedMs, title: sessionTitle(s), session: s });
  }
  for (const c of chats) items.push({ kind: "chat", key: `chat:${c.chatId}`, since: c.since, title: c.title, chatId: c.chatId, detail: c.detail, approval: c.approval });
  const rank = (i: NeedItem) => (i.kind === "blocked" || (i.kind === "chat" && i.approval) ? 0 : 1);
  return items.sort((a, b) => a.since - b.since || rank(a) - rank(b));
}

/** Items that stop work until the user acts (the badge counts only these). */
export const isUrgent = (i: NeedItem) => i.kind === "blocked" || (i.kind === "chat" && i.approval);

/** Ids of sessions that are blocked now but were not in `prevBlocked`. */
export function newlyBlocked(prevBlocked: Set<string>, sessions: CcSession[], now: number): CcSession[] {
  return sessions.filter((s) => classify(s, now) === "blocked" && !prevBlocked.has(s.id));
}

export const quotePath = (p: string) => (/[\s"']/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);
export const resumeCommand = (s: CcSession) => `cd ${quotePath(s.cwd)} && claude --resume ${s.id}`;
