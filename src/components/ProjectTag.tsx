import { projectLink, projectTag, type CcSession } from "../lib/sessions";

/** Small chip naming the claude.ai project a session came from; opens its thread. */
export function ProjectTag({ s }: { s: CcSession }) {
  const tag = projectTag(s);
  if (!tag) return null;
  const link = projectLink(s);
  return (
    <button
      className="proj-tag"
      title={link ? "Open the project thread that started this session" : tag}
      onClick={async (e) => {
        e.stopPropagation();
        if (!link) return;
        try {
          const { openUrl } = await import("@tauri-apps/plugin-opener");
          await openUrl(link);
        } catch {
          window.open(link, "_blank");
        }
      }}
    >
      {tag}
    </button>
  );
}
