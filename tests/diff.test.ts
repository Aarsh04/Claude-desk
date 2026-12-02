import { describe, expect, it } from "vitest";
import { hunks, lineDiff } from "../src/lib/diff";

describe("lineDiff", () => {
  it("finds changed lines", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { op: " ", text: "a" }, { op: "-", text: "b" }, { op: "+", text: "B" }, { op: " ", text: "c" }, { op: "+", text: "d" },
    ]);
  });
  it("treats a new file as all additions", () => {
    expect(lineDiff("", "x\ny").map((l) => l.op)).toEqual(["+", "+"]);
  });
  it("collapses unchanged runs", () => {
    const a = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
    const b = a.replace("l10", "changed");
    const h = hunks(lineDiff(a, b), 1);
    expect(h[0]).toEqual({ op: "…", text: "9 unchanged lines" });
    expect(h.filter((l) => l.op !== "…").map((l) => l.text)).toEqual(["l9", "l10", "changed", "l11"]);
  });
});
