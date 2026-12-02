import { useEffect, useRef, useState } from "react";
import { UpdatePanel } from "./UpdatePanel";
import { useLiveQuery } from "dexie-react-hooks";
import { makeClient, describeError, isTauri } from "../lib/claude";
import { ccComplete, ccDetect } from "../lib/ccBackend";
import { db, exportAll, importAll, uid, type Backup } from "../lib/db";
import { saveText } from "../lib/exporter";
import { convertClaudeExport, readClaudeExport } from "../lib/claudeImport";
import { EFFORTS, MODELS } from "../lib/models";
import { useSettings } from "../lib/settings";
import { useUI } from "../lib/store";
import type { Effort, McpServer } from "../lib/types";
import { Modal, useConfirm } from "./ui";
import { MOD } from "../lib/platform";

export function SettingsModal() {
  const s = useSettings();
  const close = () => useUI.getState().set({ settingsOpen: false });
  const [tab, setTab] = useState<"general" | "prompts" | "connectors" | "data">("general");
  const [keyDraft, setKeyDraft] = useState(s.apiKey);
  const [testing, setTesting] = useState<string | null>(null);
  const [ccStatus, setCcStatus] = useState<string | null>(null);
  const [pathDraft, setPathDraft] = useState(s.claudePath);
  const desktop = isTauri();

  const checkCc = async (ping = false) => {
    setCcStatus("Looking for Claude Code…");
    try {
      const info = await ccDetect(pathDraft);
      if (!ping) return setCcStatus(`Found ${info.version || "Claude Code"} at ${info.path}.`);
      setCcStatus(`Found ${info.version}. Sending a test message…`);
      const reply = await ccComplete("Reply with just the word: ready", "claude-haiku-5-5", pathDraft);
      setCcStatus(`Working. Claude Code replied "${reply.trim().slice(0, 40)}" using your Claude plan.`);
    } catch (e) {
      setCcStatus(describeError(e));
    }
  };
  useEffect(() => {
    if (desktop && s.backend === "claude-code") checkCc();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const testKey = async () => {
    setTesting("Checking…");
    try {
      const client = await makeClient(keyDraft.trim());
      await client.models.retrieve("claude-haiku-5-5");
      s.update({ apiKey: keyDraft.trim() });
      setTesting("Key works and is saved.");
    } catch (e) {
      setTesting(describeError(e));
    }
  };

  return (
    <Modal title="Settings" onClose={close} wide>
      <div className="tabs">
        {(["general", "prompts", "connectors", "data"] as const).map((t) => (
          <button key={t} className={`tab ${tab === t ? "on" : ""}`} onClick={() => setTab(t)}>
            {{ general: "General", prompts: "Saved prompts", connectors: "Connectors", data: "Data" }[t]}
          </button>
        ))}
      </div>

      {tab === "general" && (
        <div className="form">
          <label className="field-label">How Claude Desk talks to Claude</label>
          <div className="backend-choice">
            <label className={`choice ${s.backend === "claude-code" ? "on" : ""}`}>
              <input type="radio" checked={s.backend === "claude-code"} onChange={() => s.update({ backend: "claude-code" })} />
              <span>
                <strong>Claude Code on this computer</strong> <span className="badge">default</span>
                <span className="muted small block">
                  Uses your Claude plan through the Claude Code app you're already signed in to. No API key, no per-token bill.
                  {!desktop && " Only in the desktop app."}
                </span>
              </span>
            </label>
            <label className={`choice ${s.backend === "api" ? "on" : ""}`}>
              <input type="radio" checked={s.backend === "api"} onChange={() => s.update({ backend: "api" })} />
              <span>
                <strong>Anthropic API key</strong>
                <span className="muted small block">Pay per token from your Console account. Adds MCP connectors and diff approval for file edits.</span>
              </span>
            </label>
          </div>

          {s.backend === "claude-code" && (
            <>
              <label className="field-label">Claude Code CLI</label>
              <div className="row-btns">
                <input
                  className="text-input grow"
                  value={pathDraft}
                  placeholder="Found automatically. Set a path only if it isn't."
                  onChange={(e) => setPathDraft(e.target.value)}
                  onBlur={() => s.update({ claudePath: pathDraft.trim() })}
                />
                <button className="btn" onClick={() => checkCc(true)} disabled={!desktop}>
                  Test
                </button>
              </div>
              <div className="muted small">
                {ccStatus ?? "Install from claude.com/claude-code and run `claude` once in a terminal to sign in."}
              </div>
              <div className="checks">
                <label>
                  <input type="checkbox" checked={s.ccSaveSessions} onChange={(e) => s.update({ ccSaveSessions: e.target.checked })} /> Save chats as
                  Claude Code sessions (they show up in Claude Code and <code>claude --resume</code> continues them)
                </label>
                <label>
                  <input type="checkbox" checked={s.ccAllowApiKeyEnv} onChange={(e) => s.update({ ccAllowApiKeyEnv: e.target.checked })} /> Let Claude
                  Code use an <code>ANTHROPIC_API_KEY</code> from the environment. Off keeps chats on your Claude plan; on bills that key.
                </label>
              </div>
            </>
          )}

          <UpdatePanel />

          <label className="field-label">Anthropic API key {s.backend === "claude-code" && <span className="muted small">optional fallback</span>}</label>
          <div className="row-btns">
            <input
              className="text-input grow"
              type="password"
              value={keyDraft}
              placeholder="sk-ant-…"
              onChange={(e) => setKeyDraft(e.target.value)}
              onBlur={() => s.update({ apiKey: keyDraft.trim() })}
              autoFocus={!s.apiKey}
            />
            <button className="btn" onClick={testKey} disabled={!keyDraft.trim()}>
              Test
            </button>
          </div>
          <div className="muted small">
            {testing ??
              `${s.keychain ? "Stored in your system keychain." : "Stored only on this computer."} Get one at console.anthropic.com → API keys. Usage is billed to that account.`}
          </div>

          <div className="grid2">
            <div>
              <label className="field-label">Default model</label>
              <select value={s.defaultModel} onChange={(e) => s.update({ defaultModel: e.target.value })}>
                {MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} · ${m.input}/${m.output} per M tokens
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Default effort</label>
              <select value={s.defaultEffort} onChange={(e) => s.update({ defaultEffort: e.target.value as Effort })}>
                {EFFORTS.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <label className="field-label">
            Global instructions <span className="muted small">apply to every chat, before project instructions</span>
          </label>
          <textarea
            className="instructions"
            defaultValue={s.globalInstructions}
            placeholder="E.g. 'I'm an Android developer. Be direct, skip pleasantries, prefer Kotlin.'"
            onBlur={(e) => s.update({ globalInstructions: e.target.value })}
          />

          <div className="grid2">
            <div>
              <label className="field-label">Theme</label>
              <select value={s.theme} onChange={(e) => s.update({ theme: e.target.value as "system" })}>
                <option value="system">Match system</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </div>
            <div className="checks">
              <label>
                <input type="checkbox" checked={s.showThinking} onChange={(e) => s.update({ showThinking: e.target.checked })} /> Show
                Claude's thinking summary
              </label>
              <label>
                <input type="checkbox" checked={s.autoTitle} onChange={(e) => s.update({ autoTitle: e.target.checked })} /> Auto-name chats
                (Haiku, fractions of a cent)
              </label>
              <label>
                <input type="checkbox" checked={s.sendOnEnter} onChange={(e) => s.update({ sendOnEnter: e.target.checked })} /> Enter sends
                (otherwise {MOD}+Enter)
              </label>
            </div>
          </div>
        </div>
      )}

      {tab === "prompts" && <PromptsTab />}
      {tab === "connectors" && <ConnectorsTab />}
      {tab === "data" && <DataTab />}
    </Modal>
  );
}

function PromptsTab() {
  const prompts = useLiveQuery(() => db.prompts.orderBy("trigger").toArray(), []) ?? [];
  const [draft, setDraft] = useState({ trigger: "", name: "", body: "" });
  const confirm = useConfirm();
  const add = async () => {
    const trigger = draft.trigger.trim().replace(/^\//, "").replace(/\s+/g, "-");
    if (!trigger || !draft.body.trim()) return;
    await db.prompts.add({ id: uid(), trigger, name: draft.name.trim() || trigger, body: draft.body, createdAt: Date.now() });
    setDraft({ trigger: "", name: "", body: "" });
  };
  return (
    <div className="form">
      <p className="muted small">Type "/" at the start of the message box to insert one of these.</p>
      {prompts.map((p) => (
        <div key={p.id} className="prompt-card">
          <div className="row-btns">
            <strong>/{p.trigger}</strong>
            <span className="muted grow">{p.name}</span>
            <button className={`btn small ${confirm.armed === p.id ? "danger" : ""}`} onClick={() => confirm.ask(p.id, () => db.prompts.delete(p.id))}>
              {confirm.armed === p.id ? "Click again to delete" : "Delete"}
            </button>
          </div>
          <textarea defaultValue={p.body} onBlur={(e) => db.prompts.update(p.id, { body: e.target.value })} />
        </div>
      ))}
      <div className="prompt-card new">
        <div className="row-btns">
          <input className="text-input" placeholder="trigger, e.g. review" value={draft.trigger} onChange={(e) => setDraft({ ...draft, trigger: e.target.value })} />
          <input className="text-input grow" placeholder="Name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </div>
        <textarea placeholder="Prompt text" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
        <button className="btn primary" onClick={add} disabled={!draft.trigger.trim() || !draft.body.trim()}>
          Add prompt
        </button>
      </div>
    </div>
  );
}

function DataTab() {
  const counts = useLiveQuery(async () => ({
    projects: await db.projects.count(),
    chats: await db.chats.count(),
    messages: await db.messages.count(),
    files: await db.files.count(),
    cost: (await db.messages.toArray()).reduce((n, m) => n + (m.costUsd ?? 0), 0),
  }));
  const file = useRef<HTMLInputElement>(null);
  const caiFile = useRef<HTMLInputElement>(null);
  const [caiStatus, setCaiStatus] = useState<string | null>(null);
  const notify = useUI.getState().notify;
  return (
    <div className="form">
      <p>
        Everything is stored locally on this computer: {counts?.projects ?? 0} projects, {counts?.chats ?? 0} chats, {counts?.messages ?? 0}{" "}
        messages, {counts?.files ?? 0} knowledge files. Lifetime API spend tracked: ${(counts?.cost ?? 0).toFixed(2)}.
      </p>
      <div className="row-btns">
        <button
          className="btn primary"
          onClick={async () => {
            const b = await exportAll();
            await saveText(`claude-desk-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(b), "application/json");
          }}
        >
          Export backup (JSON)
        </button>
        <button className="btn" onClick={() => file.current?.click()}>
          Import backup
        </button>
        <input
          ref={file}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            try {
              await importAll(JSON.parse(await f.text()) as Backup);
              notify("Backup imported");
            } catch (err) {
              notify(err instanceof Error ? err.message : String(err));
            }
          }}
        />
      </div>
      <p className="muted small">Import merges into what's here; records with the same id are replaced.</p>

      <label className="field-label">Bring your chats over from claude.ai</label>
      <p className="muted small">
        On claude.ai open Settings → Privacy → Export data. You'll get an email with a zip. Pick that zip (or its conversations.json and
        projects.json) here. Projects keep their instructions and docs, chats land in their project and are tagged #imported. Importing
        again updates rather than duplicates.
      </p>
      <div className="row-btns">
        <button className="btn" onClick={() => caiFile.current?.click()}>
          Import claude.ai export
        </button>
        {caiStatus && <span className="muted small">{caiStatus}</span>}
        <input
          ref={caiFile}
          type="file"
          multiple
          accept=".zip,.json,application/zip,application/json"
          hidden
          onChange={async (e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!files.length) return;
            setCaiStatus("Reading…");
            try {
              const data = convertClaudeExport(await readClaudeExport(files));
              await importAll({ app: "claude-desk", version: 1, exportedAt: Date.now(), ...data });
              setCaiStatus(`Imported ${data.projects.length} projects, ${data.chats.length} chats, ${data.messages.length} messages, ${data.files.length} docs.`);
            } catch (err) {
              setCaiStatus(err instanceof Error ? err.message : String(err));
            }
          }}
        />
      </div>
    </div>
  );
}

type McpDraft = { name: string; transport: "http" | "stdio"; url: string; token: string; tokenHeader: string; cmd: string; env: string };
const EMPTY_DRAFT: McpDraft = { name: "", transport: "http", url: "", token: "", tokenHeader: "", cmd: "", env: "" };

/** "npx -y pkg" -> ["npx", "-y", "pkg"] (whitespace split; no quoting). */
const splitCmd = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const envToText = (env?: Record<string, string>) => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join(" ");
const textToEnv = (s: string) => {
  const out: Record<string, string> = {};
  for (const p of s.trim().split(/\s+/).filter(Boolean)) {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i)] = p.slice(i + 1);
  }
  return Object.keys(out).length ? out : undefined;
};

const MCP_PRESETS: { label: string; hint: string; draft: McpDraft }[] = [
  {
    label: "Context7 (remote)",
    hint: "Up-to-date library docs. API key optional (higher rate limits), sent as the CONTEXT7_API_KEY header.",
    draft: { ...EMPTY_DRAFT, name: "context7", url: "https://mcp.context7.com/mcp", tokenHeader: "CONTEXT7_API_KEY" },
  },
  {
    label: "Context7 (local)",
    hint: "Same docs server run locally with npx. Claude Code backend only; needs Node.js.",
    draft: { ...EMPTY_DRAFT, name: "context7", transport: "stdio", cmd: "npx -y @upstash/context7-mcp" },
  },
  {
    label: "mobile-mcp",
    hint: "Drive Android emulators and devices (needs adb / Android SDK on PATH). Claude Code backend only; needs Node.js.",
    draft: { ...EMPTY_DRAFT, name: "mobile", transport: "stdio", cmd: "npx -y @mobilenext/mobile-mcp@latest" },
  },
];

const KOTLIN_LSP_BREW = "brew install JetBrains/utils/kotlin-lsp";

function ConnectorsTab() {
  const servers = useSettings((s) => s.mcpServers);
  const update = useSettings((s) => s.update);
  const [draft, setDraft] = useState<McpDraft>(EMPTY_DRAFT);
  const [hint, setHint] = useState("");
  const [copied, setCopied] = useState(false);
  const confirm = useConfirm();
  const stdio = draft.transport === "stdio";
  const valid = !!draft.name.trim() && (stdio ? splitCmd(draft.cmd).length > 0 : /^https:\/\//.test(draft.url.trim()));
  const patch = (id: string, p: Partial<McpServer>) => update({ mcpServers: servers.map((x) => (x.id === id ? { ...x, ...p } : x)) });
  const add = () => {
    if (!valid) return;
    const base = { id: uid(), name: draft.name.trim() };
    const [command, ...args] = splitCmd(draft.cmd);
    const server: McpServer = stdio
      ? { ...base, url: "", transport: "stdio", command, args, env: textToEnv(draft.env) }
      : { ...base, url: draft.url.trim(), token: draft.token.trim() || undefined, tokenHeader: draft.tokenHeader.trim() || undefined };
    update({ mcpServers: [...servers, server] });
    setDraft(EMPTY_DRAFT);
    setHint("");
  };
  const copyBrew = () => {
    void navigator.clipboard?.writeText(KOTLIN_LSP_BREW).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="form">
      <p className="muted small">
        MCP servers Claude can call during a chat. Turn them on per chat with the 🔌 Tools button, or per project for new chats. Remote (https)
        servers work with both backends; with the API backend they must be reachable from Anthropic's side. Local (command) servers run on
        this computer and only work with the Claude Code backend. Tokens are stored on this computer.
      </p>
      {servers.map((m) =>
        m.transport === "stdio" ? (
          <div key={m.id} className="mcp-row">
            <input className="text-input" value={m.name} onChange={(e) => patch(m.id, { name: e.target.value })} />
            <input
              className="text-input"
              title="Local command (Claude Code backend only)"
              defaultValue={[m.command, ...(m.args ?? [])].join(" ")}
              onBlur={(e) => {
                const [command, ...args] = splitCmd(e.target.value);
                patch(m.id, { command: command ?? "", args });
              }}
            />
            <input
              className="text-input"
              placeholder="ENV=value (optional)"
              defaultValue={envToText(m.env)}
              onBlur={(e) => patch(m.id, { env: textToEnv(e.target.value) })}
            />
            <button
              className={`btn small ${confirm.armed === m.id ? "danger" : ""}`}
              onClick={() => confirm.ask(m.id, () => update({ mcpServers: servers.filter((x) => x.id !== m.id) }))}
            >
              {confirm.armed === m.id ? "Sure?" : "Remove"}
            </button>
          </div>
        ) : (
          <div key={m.id} className="mcp-row">
            <input className="text-input" value={m.name} onChange={(e) => patch(m.id, { name: e.target.value })} />
            <input className="text-input" value={m.url} onChange={(e) => patch(m.id, { url: e.target.value })} />
            <input
              className="text-input"
              type="password"
              placeholder={m.tokenHeader ? `${m.tokenHeader} (optional)` : "Bearer token (optional)"}
              value={m.token ?? ""}
              onChange={(e) => patch(m.id, { token: e.target.value || undefined })}
            />
            <button
              className={`btn small ${confirm.armed === m.id ? "danger" : ""}`}
              onClick={() => confirm.ask(m.id, () => update({ mcpServers: servers.filter((x) => x.id !== m.id) }))}
            >
              {confirm.armed === m.id ? "Sure?" : "Remove"}
            </button>
          </div>
        ),
      )}
      <div className="checks-inline" style={{ alignItems: "center", margin: "10px 0 2px" }}>
        <span className="muted small">Add preset:</span>
        {MCP_PRESETS.map((p) => (
          <button
            key={p.label}
            className="btn small"
            title={p.hint}
            onClick={() => {
              setDraft(p.draft);
              setHint(p.hint);
            }}
          >
            {p.label}
          </button>
        ))}
        <label className="checks-inline small">
          <input
            type="checkbox"
            checked={stdio}
            onChange={(e) => setDraft({ ...draft, transport: e.target.checked ? "stdio" : "http" })}
          />
          Local command
        </label>
      </div>
      {hint && <p className="muted small" style={{ margin: "2px 0" }}>{hint} Review, then press Add.</p>}
      <div className="mcp-row">
        <input className="text-input" placeholder="Name, e.g. github" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        {stdio ? (
          <input className="text-input" placeholder="npx -y some-mcp-server" value={draft.cmd} onChange={(e) => setDraft({ ...draft, cmd: e.target.value })} />
        ) : (
          <input className="text-input" placeholder="https://…/mcp" value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
        )}
        {stdio ? (
          <input className="text-input" placeholder="ENV=value (optional)" value={draft.env} onChange={(e) => setDraft({ ...draft, env: e.target.value })} />
        ) : (
          <input
            className="text-input"
            type="password"
            placeholder={draft.tokenHeader ? `${draft.tokenHeader} (optional)` : "Bearer token (optional)"}
            value={draft.token}
            onChange={(e) => setDraft({ ...draft, token: e.target.value })}
          />
        )}
        <button className="btn primary small" onClick={add} disabled={!valid}>
          Add
        </button>
      </div>
      <div className="approval" style={{ borderColor: "var(--border)" }}>
        <div className="approval-head">
          <strong className="small">Kotlin LSP (not an MCP server)</strong>
          <button className="btn small" onClick={copyBrew}>
            {copied ? "Copied" : "Copy brew command"}
          </button>
        </div>
        <p className="muted small" style={{ padding: "8px 12px", margin: 0 }}>
          Claude Code gets language-server code intelligence through plugins, not MCP. Install JetBrains' kotlin-lsp
          (github.com/Kotlin/kotlin-lsp) with <code>{KOTLIN_LSP_BREW}</code>, then in Claude Code run <code>/plugin</code> and enable the
          Kotlin LSP plugin. There is no MCP bridge preset here because we don't know of a maintained one. The exact plugin name may differ;
          check the <code>/plugin</code> marketplace list.
        </p>
      </div>
    </div>
  );
}
