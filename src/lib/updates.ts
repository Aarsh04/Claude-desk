import { create } from "zustand";
import { useSettings } from "./settings";

export interface UpdateStatus {
  repo: string;
  branch: string;
  behind: number;
  commits: string[];
  dirty: boolean;
}

interface UpdateState {
  status: UpdateStatus | null;
  checkedAt: number | null;
  checking: boolean;
  running: boolean;
  step: string;
  log: string[];
  error: string | null;
  /** A fresh build is ready to swap in. */
  ready: boolean;
}

export const useUpdates = create<UpdateState>(() => ({ status: null, checkedAt: null, checking: false, running: false, step: "", log: [], error: null, ready: false }));

const repo = () => useSettings.getState().sourceRepo || null;
const set = (p: Partial<UpdateState>) => useUpdates.setState(p);

async function invoke<T>(cmd: string, args?: Record<string, unknown>) {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export async function checkForUpdates(quiet = false) {
  if (useUpdates.getState().checking || useUpdates.getState().running) return;
  set({ checking: true, ...(quiet ? {} : { error: null }) });
  try {
    set({ status: await invoke<UpdateStatus>("update_check", { repo: repo() }), checkedAt: Date.now() });
  } catch (e) {
    if (!quiet) set({ error: String(e) });
  } finally {
    set({ checking: false });
  }
}

let autoRestart = false;

/** Pull, install and build, streaming progress into the store. */
export async function runUpdate(opts: { restart?: boolean } = {}) {
  if (useUpdates.getState().running) return;
  autoRestart = !!opts.restart;
  const { Channel } = await import("@tauri-apps/api/core");
  set({ running: true, step: "Starting…", log: [], error: null, ready: false });
  const ch = new Channel<string>();
  ch.onmessage = (raw) => {
    let ev: { step?: string; line?: string; done?: boolean; ok?: boolean; error?: string; canInstall?: boolean };
    try {
      ev = JSON.parse(raw);
    } catch {
      return;
    }
    if (ev.step) set({ step: ev.step });
    if (ev.line !== undefined) set({ log: [...useUpdates.getState().log, ev.line].slice(-200) });
    if (ev.done) {
      set({ running: false, step: ev.ok ? "Build finished" : "Update failed", error: ev.ok ? null : (ev.error ?? "Update failed"), ready: !!ev.canInstall });
      if (ev.ok) set({ status: useUpdates.getState().status ? { ...useUpdates.getState().status!, behind: 0, commits: [] } : null });
      if (ev.ok && ev.canInstall && autoRestart) {
        set({ step: "Restarting…" });
        void installAndRelaunch();
      }
    }
  };
  try {
    await invoke("update_run", { repo: repo(), onEvent: ch });
  } catch (e) {
    set({ running: false, error: String(e), step: "Update failed" });
  }
}

/** Quit, swap the app for the new build, relaunch. */
export async function installAndRelaunch() {
  try {
    await invoke("update_install", { repo: repo() });
  } catch (e) {
    set({ error: String(e) });
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startUpdateChecks() {
  if (timer) return;
  setTimeout(() => void checkForUpdates(true), 15_000);
  timer = setInterval(() => void checkForUpdates(true), 6 * 3_600_000);
}
