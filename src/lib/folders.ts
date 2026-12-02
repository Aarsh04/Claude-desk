/** Native folder picker (desktop app only). */
export async function pickFolder(): Promise<string | null> {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const r = await open({ directory: true, multiple: false, title: "Choose a folder Claude can read" });
    return typeof r === "string" ? r : null;
  } catch {
    return null;
  }
}

export function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}
