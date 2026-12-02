import { describe, expect, it } from "vitest";
import { buildPrompt, diffEvents, type WatchEvent } from "../src/lib/watchers";

const ev = (id: string, extra: Partial<WatchEvent> = {}): WatchEvent => ({ id, kind: "comment", author: "amy", body: "hi", url: "", createdAt: "", ...extra });

describe("diffEvents", () => {
  it("returns only unseen events, in order, without duplicates", () => {
    expect(diffEvents(["a"], [ev("a"), ev("b"), ev("c"), ev("b")]).map((e) => e.id)).toEqual(["b", "c"]);
  });
  it("returns nothing when all are seen", () => {
    expect(diffEvents(["a", "b"], [ev("a"), ev("b")])).toEqual([]);
  });
});

describe("buildPrompt", () => {
  it("describes PR events", () => {
    const p = buildPrompt({ kind: "github-pr", repo: "o/r", number: 7, channel: "" }, [ev("x", { kind: "review changes_requested", body: "fix\nthis" })]);
    expect(p).toContain("New events on PR o/r#7:");
    expect(p).toContain("- [review changes_requested by amy] fix this");
    expect(p).toContain("Handle them: reply/fix as appropriate, then summarise.");
  });
});
