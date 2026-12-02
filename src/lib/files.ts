import type { FileKind, MessageAttachment } from "./types";

const TEXT_EXT =
  /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|xml|html?|css|scss|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|sql|r|lua|dart|scala|vue|svelte|ini|cfg|conf|env|log|tex|gradle|proto|graphql)$/i;
const IMAGE_MIME = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export const MAX_FILE_BYTES = 30 * 1024 * 1024;

export function kindOf(name: string, mime: string): FileKind | null {
  if (mime === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
  if (IMAGE_MIME.includes(mime)) return "image";
  if (mime.startsWith("text/") || mime === "application/json" || TEXT_EXT.test(name)) return "text";
  return null;
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

/** Read a dropped/picked file into something we can store and send. */
export async function readFile(file: File): Promise<MessageAttachment> {
  if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is larger than 30 MB.`);
  const kind = kindOf(file.name, file.type);
  if (!kind) throw new Error(`${file.name}: unsupported type. Text, code, PDF and images work.`);
  const mime = kind === "pdf" ? "application/pdf" : kind === "text" ? "text/plain" : file.type;
  if (kind === "text") return { name: file.name, mime, kind, size: file.size, text: await file.text() };
  return { name: file.name, mime, kind, size: file.size, data: toBase64(await file.arrayBuffer()) };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Rough token estimate: about 4 characters per token for text. */
export function estimateTokens(a: { kind: FileKind; text?: string; size: number }): number {
  if (a.kind === "text") return Math.ceil((a.text?.length ?? 0) / 4);
  if (a.kind === "image") return 1600;
  return Math.ceil(a.size / 50); // PDFs: very rough
}
