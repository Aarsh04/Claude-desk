import type { Effort, Usage } from "./types";

export interface ModelInfo {
  id: string;
  label: string;
  /** USD per million tokens. */
  input: number;
  output: number;
  cacheRead: number;
  note: string;
}

// Prices from Anthropic's public price list (Dec 2026). Cache writes bill at 1.25x input.
export const MODELS: ModelInfo[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5", input: 4, output: 20, cacheRead: 0.2, note: "Default. Best balance for hard work." },
  { id: "claude-fable-5-2", label: "Fable 5.2", input: 8, output: 40, cacheRead: 0.2, note: "Most capable. Slower, pricier." },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", input: 2, output: 10, cacheRead: 0.1, note: "Fast everyday model." },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", input: 0.1, output: 0.5, cacheRead: 0.01, note: "Cheapest. Quick lookups." },
];

export const DEFAULT_MODEL = "claude-opus-5-5";
export const TITLE_MODEL = "claude-haiku-5-5";

export const EFFORTS: { id: Effort; label: string }[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

export function modelInfo(id: string): ModelInfo {
  return MODELS.find((m) => m.id === id) ?? { id, label: id, input: 0, output: 0, cacheRead: 0, note: "" };
}

export function costOf(model: string, u: Usage): number {
  const m = modelInfo(model);
  return (
    (u.input * m.input + u.output * m.output + u.cacheRead * m.cacheRead + u.cacheWrite * m.input * 1.25) / 1_000_000
  );
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
