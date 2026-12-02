import type Anthropic from "@anthropic-ai/sdk";

/**
 * Client-side tools that let Claude look at (and optionally edit) one folder on this
 * computer. They run in the Rust shell, which refuses any path outside the folder.
 */

type Tool = Anthropic.Beta.BetaTool;

const READ_TOOLS: Tool[] = [
  {
    name: "list_files",
    description:
      "List files and folders in the user's linked folder. Paths are relative to the folder root. Folders end with '/'. Common build and dependency folders are skipped.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder to list, relative to the root. Empty string for the root." },
        depth: { type: "integer", description: "How many levels deep to list, 1 to 6. Default 2." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the linked folder. Use list_files or search_files first to find paths.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "File path relative to the folder root." } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "search_files",
    description: "Case-insensitive text search across files in the linked folder. Returns path, line number and the matching line.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to look for." },
        path: { type: "string", description: "Optional sub-folder to limit the search to." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

const WRITE_TOOL: Tool = {
  name: "write_file",
  description:
    "Create or overwrite a text file in the linked folder with the full new content. Read the file first when changing it, and write the complete file, not a diff.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the folder root." },
      content: { type: "string", description: "The complete file content." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

export const LOCAL_TOOL_NAMES = new Set(["list_files", "read_file", "search_files", "write_file"]);

export function localTools(allowEdits: boolean): Tool[] {
  // Stream tool input as it is generated so large file writes don't arrive in one burst.
  return [...READ_TOOLS, ...(allowEdits ? [WRITE_TOOL] : [])].map((t) => ({ ...t, eager_input_streaming: true }) as Tool);
}

export function describeCall(name: string, input: Record<string, unknown>): string {
  const p = typeof input.path === "string" && input.path ? input.path : "/";
  switch (name) {
    case "list_files":
      return `Listing ${p}`;
    case "read_file":
      return `Reading ${p}`;
    case "search_files":
      return `Searching for "${String(input.query ?? "")}"`;
    case "write_file":
      return `Writing ${p}`;
    default:
      return name;
  }
}

const isStr = (v: unknown): v is string => typeof v === "string";

/** Check a tool input against its schema; eager streaming means inputs can arrive truncated. */
export function validateInput(name: string, input: unknown): string | null {
  if (!input || typeof input !== "object") return "Input must be an object.";
  const i = input as Record<string, unknown>;
  switch (name) {
    case "list_files":
      if (!isStr(i.path)) return "path must be a string";
      if (i.depth !== undefined && typeof i.depth !== "number") return "depth must be a number";
      return null;
    case "read_file":
      return isStr(i.path) && i.path ? null : "path is required";
    case "search_files":
      if (!isStr(i.query) || !i.query) return "query is required";
      return i.path === undefined || isStr(i.path) ? null : "path must be a string";
    case "write_file":
      return isStr(i.path) && i.path && isStr(i.content) ? null : "path and content are required";
    default:
      return `Unknown tool ${name}`;
  }
}

export type ToolRunner = (name: string, input: Record<string, unknown>) => Promise<string>;

/** Asked before each write; resolves true to go ahead. */
export type ApproveEdit = (e: { path: string; oldText: string; newText: string; isNew: boolean }) => Promise<boolean>;

/** Runs the tools against a folder through the Tauri commands. */
export function folderRunner(root: string, allowEdits: boolean, approve?: ApproveEdit): ToolRunner {
  return async (name, input) => {
    const { invoke } = await import("@tauri-apps/api/core");
    switch (name) {
      case "list_files": {
        const r = await invoke<{ entries: string[]; truncated: boolean }>("fs_list", {
          root,
          path: input.path ?? "",
          depth: input.depth ?? 2,
        });
        return r.entries.join("\n") + (r.truncated ? "\n… (truncated; list a sub-folder)" : "") || "(empty folder)";
      }
      case "read_file":
        return invoke<string>("fs_read", { root, path: input.path });
      case "search_files": {
        const hits = await invoke<{ path: string; line: number; text: string }[]>("fs_search", {
          root,
          query: input.query,
          path: input.path ?? null,
        });
        return hits.length ? hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join("\n") : "No matches.";
      }
      case "write_file": {
        if (!allowEdits) throw new Error("Editing is turned off for this chat.");
        if (approve) {
          let oldText = "";
          let isNew = false;
          try {
            oldText = await invoke<string>("fs_read", { root, path: input.path });
          } catch {
            isNew = true;
          }
          const ok = await approve({ path: String(input.path), oldText, newText: String(input.content), isNew });
          if (!ok) throw new Error("The user declined this edit. Ask what they'd like instead.");
        }
        const n = await invoke<number>("fs_write", { root, path: input.path, content: input.content });
        return `Wrote ${n} bytes to ${String(input.path)}.`;
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  };
}
