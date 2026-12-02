import { describe, expect, it } from "vitest";
import { createCcParser, fileChangeOf } from "../src/lib/ccBackend";

describe("fileChangeOf", () => {
  it("applies an Edit to the original", () => {
    expect(fileChangeOf({ filePath: "/a.txt", oldString: "two", newString: "2", originalFile: "one\ntwo\n", replaceAll: false })).toEqual({
      path: "/a.txt",
      before: "one\ntwo\n",
      after: "one\n2\n",
    });
  });
  it("treats a Write create as a new file", () => {
    expect(fileChangeOf({ type: "create", filePath: "/b.txt", content: "hi", originalFile: null })).toEqual({ path: "/b.txt", before: null, after: "hi" });
  });
  it("ignores Read results", () => {
    expect(fileChangeOf({ type: "text", file: { filePath: "/a.txt", content: "x" } })).toBeNull();
  });
  it("keeps the first before and the latest after per file", () => {
    const p = createCcParser({});
    const ev = (r: object) => JSON.stringify({ type: "user", message: { content: [] }, tool_use_result: r });
    p.feed(ev({ filePath: "/a", oldString: "a", newString: "b", originalFile: "a" }));
    p.feed(ev({ filePath: "/a", oldString: "b", newString: "c", originalFile: "b" }));
    expect(p.st.fileChanges).toEqual([{ path: "/a", before: "a", after: "c" }]);
  });
});
