import { create } from "zustand";
import { DEFAULT_MODEL } from "./models";
import type { Effort, McpServer } from "./types";

export interface Settings {
  apiKey: string;
  defaultModel: string;
  defaultEffort: Effort;
  /** Prepended to every conversation, before project instructions. */
  globalInstructions: string;
  theme: "system" | "light" | "dark";
  showThinking: boolean;
  autoTitle: boolean;
  sendOnEnter: boolean;
  mcpServers: McpServer[];
  /** "claude-code" drives the local CLI on your Claude plan; "api" uses an API key. */
  backend: "claude-code" | "api";
  /** Optional explicit path to the `claude` CLI. */
  claudePath: string;
  /** Save Claude Code-backed chats as real Claude Code sessions (resumable with `claude --resume`). */
  ccSaveSessions: boolean;
  /** Let Claude Code see ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN from the environment (bills the API instead of the plan). */
  ccAllowApiKeyEnv: boolean;
  /** Source folder the app was built from, for in-app updates. */
  sourceRepo: string;
}

const KEY = "claude-desk.settings";

const defaults: Settings = {
  apiKey: "",
  defaultModel: DEFAULT_MODEL,
  defaultEffort: "high",
  globalInstructions: "",
  theme: "system",
  showThinking: true,
  autoTitle: true,
  sendOnEnter: true,
  mcpServers: [],
  backend: "claude-code",
  claudePath: "",
  ccSaveSessions: true,
  ccAllowApiKeyEnv: false,
  sourceRepo: "~/claude-desk",
};

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...defaults, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return defaults;
}

interface SettingsStore extends Settings {
  update: (patch: Partial<Settings>) => void;
  /** True when the key lives in the OS keychain (desktop app). */
  keychain: boolean;
}

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/**
 * In the desktop app the API key is kept in the OS keychain, not in app storage.
 * Call once at startup; moves a key saved by an older version into the keychain.
 */
export async function loadKeyFromKeychain() {
  if (!inTauri()) return;
  try {
    const legacy = useSettings.getState().apiKey;
    const stored = await invoke<string | null>("get_api_key");
    if (stored) useSettings.setState({ apiKey: stored, keychain: true });
    else if (legacy) {
      await invoke("set_api_key", { key: legacy });
      useSettings.setState({ keychain: true });
    } else useSettings.setState({ keychain: true });
    persist(useSettings.getState());
  } catch (e) {
    console.warn("Keychain unavailable, keeping the key in app storage", e);
  }
}

function persist(all: Settings & { keychain?: boolean }) {
  const { keychain, ...rest } = all as Settings & { keychain?: boolean; update?: unknown };
  delete (rest as { update?: unknown }).update;
  if (keychain) rest.apiKey = "";
  try {
    localStorage.setItem(KEY, JSON.stringify(rest));
  } catch {
    /* ignore */
  }
}

export const useSettings = create<SettingsStore>((set, get) => ({
  ...load(),
  keychain: false,
  update: (patch) => {
    set(patch);
    if (patch.apiKey !== undefined && get().keychain) {
      invoke("set_api_key", { key: patch.apiKey }).catch((e) => console.warn("Could not save key to keychain", e));
    }
    persist(get());
  },
}));
