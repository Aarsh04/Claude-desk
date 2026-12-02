/** "⌘" on macOS, "Ctrl" elsewhere, for shortcut labels. */
export const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl";
