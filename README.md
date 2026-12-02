# Claude Desk

A personal desktop client for Claude, built because the official app's Projects felt limiting.
Tauri 2 (Rust shell, tiny binary) + React/TypeScript. Everything is stored locally on your machine.

**No API key needed.** By default the app talks to Claude through **Claude Code on your computer**, which is already signed in with your Claude plan, so chats count against your plan instead of a per-token bill. An Anthropic API key is an optional second backend (Settings → General) that adds MCP connectors and per-edit diff approval.

![Chat in a project](docs/chat.png)

## Install

1. **Install Claude Code and sign in** (Claude Desk talks to Claude through it, so there's no API key to set up): follow [claude.com/claude-code](https://claude.com/claude-code), then run `claude` once in a terminal.
2. **Install Claude Desk** from the [latest release](https://github.com/Aarsh04/Claude-desk/releases/latest):

| System | Download | Notes |
|---|---|---|
| macOS (Apple Silicon and Intel) | `Claude.Desk_<version>_universal.dmg` | Drag to Applications. The first time, right-click the app → **Open** (not notarized yet). |
| Windows 10/11 | `Claude.Desk_<version>_x64_en-US.msi` or `_x64-setup.exe` | If SmartScreen warns, **More info → Run anyway**. |
| Linux | `.AppImage` (any distro) or `_amd64.deb` (Debian/Ubuntu) | `chmod +x Claude.Desk_*.AppImage && ./Claude.Desk_*.AppImage` or `sudo apt install ./Claude.Desk_*_amd64.deb` |

Or one line on macOS / Linux, which also skips the macOS "unidentified developer" prompt:

```bash
curl -fsSL https://raw.githubusercontent.com/Aarsh04/Claude-desk/main/scripts/install.sh | bash
```

Homebrew (once the tap is published, see `packaging/homebrew/`): `brew install --cask Aarsh04/tap/claude-desk`.

Open the app and check Settings → General → **Test**: it should find Claude Code. To use an Anthropic API key instead, switch the backend there.

### Why the security warnings

Release builds aren't code-signed yet, so macOS Gatekeeper and Windows SmartScreen warn the first time. Fixing that needs:
- **macOS:** an Apple Developer account ($99/year) with a *Developer ID Application* certificate. Add the `APPLE_*` secrets listed in `.github/workflows/release.yml` and the builds are signed and notarized automatically.
- **Windows:** an OV/EV code-signing certificate (or Azure Trusted Signing). SmartScreen warnings fade as a signed app builds reputation.

### Publishing a release

```bash
# bump "version" in src-tauri/tauri.conf.json and package.json, then
git tag v0.2.0 && git push origin v0.2.0
```

The "Build desktop app" workflow builds all three platforms and publishes the release with the installers attached. Running it from the Actions tab instead makes a draft release for testing.

## What it does

**Organize**
- **Projects** with their own instructions, description, color, default model, and knowledge files (text, code, Markdown, CSV, JSON, PDF, images). Toggle individual files in or out of context without deleting them.
- **Nested folders** inside each project (and in the Inbox). Drag chats onto folders, folders into folders, and chats onto other projects.
- **Tags** on any chat, with a tag filter in the sidebar and `#tag` in search.
- **Pin**, **archive**, rename, duplicate, and move chats.

**Chat**
- Streaming replies with Markdown, syntax-highlighted code and copy buttons.
- Model picker per chat (Opus 5.5 default, Fable 5.2, Sonnet 5.5, Haiku 5.5) and an **effort** picker (low → max).
- Claude's **thinking summary** shown live, collapsible afterwards.
- **Web search** toggle per chat, with source chips under the reply.
- **Edit and resend** any of your messages, **regenerate** any reply, **stop** mid-stream (partial text is kept), **retry** after errors.
- **Fork from here**: copy a chat up to any message into a new chat to try a different direction.
- **Try another model**: regenerate any reply with a different model in one click.
- **Queue messages**: keep typing while Claude is answering; the next message is sent as soon as the reply finishes.
- **Linked folder** (desktop app): point a chat or a whole project at a folder on your computer and Claude can list, search and read files there with tools. Turn on **Allow edits** per chat to let it write files too; every write shows a diff and waits for your OK (or "don't ask again in this chat"). The Rust side refuses any path outside the folder.
- **Connectors (MCP)**: add remote MCP servers in Settings → Connectors and switch them on per chat (🔌 Tools) or per project. Tool calls show under the reply.
- Attach files to a single message (drag, paste or 📎), separate from project knowledge.
- **Per-chat instructions** layered on top of project instructions, which sit on top of **global instructions**.
- **Saved prompts**: type `/` in the message box to insert one.
- Auto-generated chat titles (Haiku, fractions of a cent).

**Long chats**
- A **context meter** in every chat. Past 150k tokens it offers **Hand off to new chat**: Claude writes a brief (goal, decisions, state, next step) and a fresh chat starts with it, so you keep going without the slow, expensive long context. Also in the chat ⋯ menu any time.
- **Save to project** on any reply turns it into a project knowledge file, so every future chat in that project knows it.

**Claude Code sessions dashboard**
- One screen for every Claude Code session on this computer (read live from `~/.claude/projects`, refreshed every few seconds).
- Each card shows state (**Working**, **Needs you** when a tool call is waiting on permission, **Your turn** when Claude finished), folder, git branch, model, the last message, and a context meter.
- Group by state, by feature (titles like `Feature: task` group under "Feature"), or by folder.
- **Hand off to a fresh session**: forks the session to write a brief (the original is untouched), starts a new session in the same folder seeded with it, and copies `claude --resume <id>` for you.
- Copy the resume command or open the folder from any card.

**Find**
- **Ctrl/Cmd+K** searches every chat's title and messages. Words are ANDed, `"exact phrase"` works, `#tag` filters. Picking a hit jumps to that exact message.

**Cost and data**
- Tokens and dollar cost per message, per chat, per project, and lifetime. Prompt caching is on for the system prompt, project files and history, so long project chats are much cheaper on later turns.
- Server-side refusal fallback is enabled, so a policy decline is retried on a fallback model automatically.
- Export any chat as Markdown. Export/import a full JSON backup.
- **Import from claude.ai**: Settings → Data → pick the zip from claude.ai's "Export data". Projects keep their instructions and docs; chats land in their project tagged `#imported`. Re-importing updates instead of duplicating.
- In the desktop app the API key lives in the **OS keychain** (macOS Keychain, Windows Credential Manager, Secret Service on Linux).

## Keyboard

| Keys | Action |
|---|---|
| Ctrl/Cmd K | Search everything |
| Ctrl/Cmd N | New chat in the current project |
| Ctrl/Cmd \\ | Toggle sidebar |
| Ctrl/Cmd . | Toggle project panel |
| Ctrl/Cmd , | Settings |
| Enter / Shift+Enter | Send / newline (switchable to Ctrl+Enter in Settings) |

## Build from source

```bash
# once: install Rust (https://rustup.rs) and Node 20+
# Linux also needs: sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf
npm install
npm run tauri dev      # run the desktop app with hot reload
npm run tauri build    # build an installer for this machine (in src-tauri/target/release/bundle)
```

`npm run dev` also runs the UI in a normal browser at http://localhost:1420, which is handy for UI work (it calls the API directly with CORS).

How the Claude Code backend works: each turn runs `claude -p` with streaming JSON output, no session persistence, no MCP servers, and only the tools the chat needs (Read for attachments, Read/Glob/Grep for a linked folder, plus Edit/Write when edits are allowed, WebSearch/WebFetch when web is on). The conversation so far is sent as a transcript, so edit, regenerate, fork and model switching all work.

## How it's built

```
src/
  lib/
    claude.ts     API calls: system prompt layering, history → messages, streaming, caching, titles
    actions.ts    send / regenerate / edit / retry / stop, live streaming state
    db.ts         IndexedDB (Dexie): projects, files, folders, chats, messages, prompts; fork, backup
    search.ts     pure search + ranking (tested)
    models.ts     model list, prices, cost math
  components/     Sidebar, ChatView, Composer, ProjectPanel, ProjectHome, CommandPalette, SettingsModal
src-tauri/        Rust shell: native HTTP (no CORS, key never leaves the app), save dialog, file writes
tests/            Vitest unit tests
```

Notes on the API usage:
- Assistant turns are stored as the raw content blocks the API returned and replayed unchanged, so thinking blocks and web search results stay valid across turns and model switches.
- Requests use adaptive thinking with summarized display, `output_config.effort`, and `max_tokens: 64000` over streaming.
- In the desktop app, requests go through `tauri-plugin-http` (scoped to `api.anthropic.com` only).

## Ideas for next

- Full-text index (SQLite FTS) once history gets large.
- Cloud (claude.ai/code) sessions in the dashboard, if a usable API for them becomes available.

## Project mode (planner + code orchestrator)

Turn it on in a project's panel (the project needs its repo folder linked, and Node.js installed).

- **Planner**: a chat you talk to. It plans, remembers decisions and answers lookups itself with read-only repo access
  (Read/Grep/Glob, `git log/diff/show/status/blame`), so "what's the padding on snippet A" is one hop. It hands real work
  to the orchestrator in a ` ```to-orchestrator ` block, and is the only one that asks you questions.
- **Code orchestrator**: one Claude Code session in the repo (`claude -p --resume`). It starts workers with
  ` ```desk-spawn ` blocks and keeps `orchestra/state.md` current. Open it from the panel to talk to it directly.
- **Workers**: up to 5 at once (queue beyond that), each a Claude Code session in its own git worktree (`claude -w`).
  Open any worker to talk to it; the orchestrator gets a note.
- **Permission policy, set once per project**: allow/deny rules passed to every session with `--settings`. Anything outside
  it goes through an approval bridge (`--permission-prompt-tool`, `orchestra/desk-approve.mjs`) and shows up once in
  Needs you with Allow once / Always allow for project / Deny.
- **Review before push**: commits are allowed; every `git push` becomes a review card with Open in Android Studio and
  Un-commit for review (`git reset --soft` to the branch base, so the file-by-file changes show in Android Studio's Commit
  window; Put commits back restores them). Nothing pushes until you approve.
- **Always blocked** (a PreToolUse hook, `orchestra/desk-guard.mjs`): force pushes, pushes to main/master, push chained with
  other commands, `rm -rf` outside the repo, reading production secrets.
- **Daily budget**: API-equivalent cost per project per day; turns stop once it's reached (workers also get `--max-budget-usd`).

Limits: needs the desktop app running (it drives the sessions); approvals wait up to 6 hours; the budget is API-equivalent
cost, not what a Claude plan bills.

## Locks

Parallel Claude Code sessions often fight over Android emulators (`emulator-5554`, `emulator-5556`) and the
Charles (`charles:8888`) / mitmproxy (`mitmproxy:8080`) proxy. The **Locks** panel in the sidebar shows who holds
each one, plus a live probe (is the port listening, does `adb devices` list the emulator). Locks live in
`~/.claude-desk/locks.json` and expire (default 120 minutes).

Sessions can claim from the shell with `scripts/desk-lock` (needs `python3`; put it on your `PATH`):

```sh
desk-lock claim emulator-5554 "Feature: checkout" "running UI tests" 60   # exits 1 if someone else holds it
desk-lock release emulator-5554
desk-lock list
```

Snippet for `CLAUDE.md`:

```md
## Shared resources
Before using an Android emulator or the Charles/mitmproxy proxy, run
`desk-lock claim <resource> "<this session's task>"` (resources: emulator-5554, emulator-5556,
charles:8888, mitmproxy:8080). If it exits 1, pick another resource or wait; never use one held
by someone else. Run `desk-lock release <resource>` as soon as you are done.
```
