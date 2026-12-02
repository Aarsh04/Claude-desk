import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: any }[] = [];
const files: Record<string, string> = { "a.txt": "old" };
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === "fs_read") {
      if (!(args.path in files)) throw new Error("Not found");
      return files[args.path];
    }
    if (cmd === "fs_write") return (files[args.path] = args.content).length;
    if (cmd === "fs_list") return { entries: ["a.txt", "src/"], truncated: false };
    if (cmd === "fs_search") return [{ path: "a.txt", line: 1, text: "old" }];
    throw new Error(cmd);
  },
}));

import { folderRunner, localTools, validateInput } from "../src/lib/localTools";

beforeEach(() => (calls.length = 0));

describe("folder tools", () => {
  it("only offers write_file when edits are allowed", () => {
    expect(localTools(false).map((t) => t.name)).toEqual(["list_files", "read_file", "search_files"]);
    expect(localTools(true).map((t) => t.name)).toContain("write_file");
  });

  it("asks before writing and shows the old content", async () => {
    const seen: any[] = [];
    const run = folderRunner("/root", true, async (e) => (seen.push(e), true));
    await run("write_file", { path: "a.txt", content: "new" });
    expect(seen[0]).toMatchObject({ path: "a.txt", oldText: "old", newText: "new", isNew: false });
    expect(files["a.txt"]).toBe("new");
    await run("write_file", { path: "b.txt", content: "x" });
    expect(seen[1].isNew).toBe(true);
  });

  it("does not write when declined", async () => {
    const run = folderRunner("/root", true, async () => false);
    await expect(run("write_file", { path: "a.txt", content: "nope" })).rejects.toThrow(/declined/);
    expect(calls.some((c) => c.cmd === "fs_write")).toBe(false);
  });

  it("refuses writes when edits are off", async () => {
    await expect(folderRunner("/root", false)("write_file", { path: "a.txt", content: "x" })).rejects.toThrow(/turned off/);
  });

  it("formats list and search results", async () => {
    const run = folderRunner("/root", false);
    expect(await run("list_files", { path: "" })).toBe("a.txt\nsrc/");
    expect(await run("search_files", { query: "old" })).toBe("a.txt:1: old");
  });

  it("validates truncated inputs", () => {
    expect(validateInput("write_file", { path: "a" })).toMatch(/required/);
    expect(validateInput("read_file", { path: "a" })).toBeNull();
  });
});
