import { describe, expect, it } from "vitest";
import { convertClaudeExport } from "../src/lib/claudeImport";

describe("convertClaudeExport", () => {
  const exp = {
    projects: [{ uuid: "p1", name: "Thesis", description: "PhD", prompt_template: "Be rigorous.", created_at: "2026-01-01T00:00:00Z", docs: [{ uuid: "d1", filename: "outline.md", content: "# Outline" }] }],
    conversations: [
      {
        uuid: "c1", name: "Lit review", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-03T00:00:00Z", project_uuid: "p1",
        chat_messages: [
          { uuid: "m1", sender: "human", text: "hi", content: [{ type: "text", text: "hi" }], created_at: "2026-01-02T00:00:00Z", attachments: [{ file_name: "a.txt", file_size: 3, extracted_content: "abc" }], files: [{ file_name: "pic.png" }] },
          { uuid: "m2", sender: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "hello" }], created_at: "2026-01-02T00:00:00Z" },
        ],
      },
      { uuid: "c2", name: "Empty", chat_messages: [] },
    ],
  };
  const out = convertClaudeExport(exp, 0);

  it("maps projects, instructions and docs", () => {
    expect(out.projects[0]).toMatchObject({ id: "cai-p1", name: "Thesis", instructions: "Be rigorous." });
    expect(out.files[0]).toMatchObject({ projectId: "cai-p1", name: "outline.md", text: "# Outline", kind: "text" });
  });
  it("maps conversations into their project and skips empty ones", () => {
    expect(out.chats).toHaveLength(1);
    expect(out.chats[0]).toMatchObject({ id: "cai-c1", projectId: "cai-p1", title: "Lit review", tags: ["imported"] });
  });
  it("keeps text, attachments and message order", () => {
    const [u, a] = out.messages;
    expect(u.role).toBe("user");
    expect(u.attachments?.[0]).toMatchObject({ name: "a.txt", text: "abc" });
    expect(u.text).toContain("pic.png");
    expect(a).toMatchObject({ role: "assistant", text: "hello" });
    expect(a.createdAt).toBeGreaterThan(u.createdAt);
  });
});
