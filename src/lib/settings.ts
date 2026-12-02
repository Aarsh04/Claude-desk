import { create } from "zustand";
import { DEFAULT_MODEL } from "./models";
import type { Effort } from "./types";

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
}

export const useSettings = create<SettingsStore>((set, get) => ({
  ...load(),
  update: (patch) => {
    set(patch);
    const { update: _u, ...rest } = { ...get(), ...patch };
    try {
      localStorage.setItem(KEY, JSON.stringify(rest));
    } catch {
      /* ignore */
    }
  },
}));
