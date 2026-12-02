import type { Chat, Message } from "./types";

export interface SearchHit {
  chatId: string;
  messageId?: string;
  title: string;
  snippet: string;
  score: number;
  updatedAt: number;
}

export interface SearchQuery {
  terms: string[];
  tags: string[];
  inProject?: string;
}

/**
 * Parse a query like `rust async #work project:abc`.
 * Words are ANDed; `#tag` filters by tag; quoted phrases stay together.
 */
export function parseQuery(q: string): SearchQuery {
  const terms: string[] = [];
  const tags: string[] = [];
  let inProject: string | undefined;
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q))) {
    const tok = (m[1] ?? m[2]).trim();
    if (!tok) continue;
    if (!m[1] && tok.startsWith("#") && tok.length > 1) tags.push(tok.slice(1).toLowerCase());
    else if (!m[1] && tok.startsWith("project:")) inProject = tok.slice(8);
    else terms.push(tok.toLowerCase());
  }
  return { terms, tags, inProject };
}

export function makeSnippet(text: string, term: string, radius = 70): string {
  const lower = text.toLowerCase();
  const i = term ? lower.indexOf(term) : -1;
  if (i === -1) return text.slice(0, radius * 2).replace(/\s+/g, " ");
  const start = Math.max(0, i - radius);
  const end = Math.min(text.length, i + term.length + radius);
  return (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "");
}

/** Rank chats by title and message matches. Pure, so it is easy to test. */
export function searchChats(chats: Chat[], messages: Message[], raw: string, limit = 50): SearchHit[] {
  const q = parseQuery(raw);
  const byId = new Map(chats.map((c) => [c.id, c]));
  const eligible = (c: Chat) =>
    (!q.tags.length || q.tags.every((t) => c.tags.map((x) => x.toLowerCase()).includes(t))) &&
    (!q.inProject || c.projectId === q.inProject);

  const hits = new Map<string, SearchHit>();

  for (const c of chats) {
    if (!eligible(c)) continue;
    const title = c.title.toLowerCase();
    const tagText = c.tags.join(" ").toLowerCase();
    if (!q.terms.length) {
      if (q.tags.length || q.inProject)
        hits.set(c.id, { chatId: c.id, title: c.title, snippet: c.tags.map((t) => `#${t}`).join(" "), score: 1, updatedAt: c.updatedAt });
      continue;
    }
    if (q.terms.every((t) => title.includes(t) || tagText.includes(t))) {
      hits.set(c.id, { chatId: c.id, title: c.title, snippet: "Title match", score: 10, updatedAt: c.updatedAt });
    }
  }

  if (q.terms.length) {
    // Per chat, a message must contain every term (across title + message also counts).
    for (const m of messages) {
      const c = byId.get(m.chatId);
      if (!c || !eligible(c)) continue;
      const text = m.text.toLowerCase();
      const title = c.title.toLowerCase();
      if (!q.terms.every((t) => text.includes(t) || title.includes(t))) continue;
      const occurrences = q.terms.reduce((n, t) => n + (text.split(t).length - 1), 0);
      const score = 1 + Math.min(occurrences, 10) * 0.5 + (m.role === "user" ? 0.5 : 0);
      const prev = hits.get(c.id);
      const firstTerm = q.terms.find((t) => text.includes(t)) ?? q.terms[0];
      if (!prev || prev.score < score + (prev.snippet === "Title match" ? 10 : 0)) {
        hits.set(c.id, {
          chatId: c.id,
          messageId: m.id,
          title: c.title,
          snippet: makeSnippet(m.text, firstTerm),
          score: (prev?.snippet === "Title match" ? 10 : 0) + score,
          updatedAt: c.updatedAt,
        });
      }
    }
  }

  return [...hits.values()].sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt).slice(0, limit);
}
