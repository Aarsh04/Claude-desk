import { describe, expect, it } from "vitest";
import { buildMessages, buildSystem } from "../src/lib/claude";
import type { Message, Project, ProjectFile } from "../src/lib/types";

const msg = (p: Partial<Message>): Message => ({ id: Math.random().toString(), chatId: "c", role: "user", text: "", createdAt: 0, ...p });
const project: Project = { id: "p", name: "Android", description: "app", instructions: "Use Kotlin.", color: "#000", createdAt: 0, updatedAt: 0 };
const file = (p: Partial<ProjectFile>): ProjectFile => ({ id: "f", projectId: "p", name: "notes.md", mime: "text/plain", size: 5, kind: "text", text: "hello", enabled: true, createdAt: 0, ...p });

describe("buildSystem", () => {
  it("layers global, project and chat instructions into one cached block", () => {
    const sys = buildSystem({ globalInstructions: "Be brief.", project, projectFiles: [file({})], chatInstructions: "Bullets." });
    expect(sys).toHaveLength(1);
    expect(sys[0].cache_control).toEqual({ type: "ephemeral" });
    const t = sys[0].text;
    expect(t.indexOf("Be brief.")).toBeLessThan(t.indexOf("Use Kotlin."));
    expect(t.indexOf("Use Kotlin.")).toBeLessThan(t.indexOf("Bullets."));
    expect(t).toContain("notes.md");
  });
  it("omits empty sections", () => {
    const t = buildSystem({ globalInstructions: "  " })[0].text;
    expect(t).not.toContain("user_preferences");
    expect(t).not.toContain("project");
  });
});

describe("buildMessages", () => {
  it("puts enabled project files first with a cache breakpoint", () => {
    const out = buildMessages([msg({ text: "hi" })], [file({}), file({ id: "g", name: "off.md", enabled: false })]);
    const blocks = out[0].content as any[];
    expect(blocks[0]).toMatchObject({ type: "document", title: "notes.md", cache_control: { type: "ephemeral" } });
    expect(blocks.some((b) => b.title === "off.md")).toBe(false);
    expect(blocks[1]).toMatchObject({ type: "text", text: "hi" });
  });
  it("replays raw assistant blocks and caches the final block", () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig" } as any;
    const out = buildMessages([
      msg({ text: "a" }),
      msg({ role: "assistant", text: "b", blocks: [thinking, { type: "text", text: "b" }] }),
      msg({ text: "c" }),
    ]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect((out[1].content as any[])[0]).toBe(thinking);
    expect((out[2].content as any[]).at(-1).cache_control).toEqual({ type: "ephemeral" });
  });
  it("drops failed assistant turns and merges the user turns around them", () => {
    const out = buildMessages([msg({ text: "a" }), msg({ role: "assistant", text: "", error: "boom" }), msg({ text: "b" })]);
    expect(out).toHaveLength(1);
    expect((out[0].content as any[]).map((b) => b.text)).toEqual(["a", "b"]);
  });
  it("keeps partial text of a stopped reply", () => {
    const out = buildMessages([msg({ text: "a" }), msg({ role: "assistant", text: "half", error: "Stopped." }), msg({ text: "b" })]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });
  it("sends attachments before the typed text", () => {
    const out = buildMessages([msg({ text: "what is this", attachments: [{ name: "a.png", mime: "image/png", kind: "image", data: "AAA", size: 3 }] })]);
    const blocks = out[0].content as any[];
    expect(blocks[0].type).toBe("image");
    expect(blocks[1].text).toBe("what is this");
  });
});
