import { useLiveQuery } from "dexie-react-hooks";
import { createChat, sendMessage } from "../lib/actions";
import { db } from "../lib/db";
import { useUI } from "../lib/store";
import { Composer } from "./Composer";
import { MOD } from "../lib/platform";

/** Landing view for a project (or the Inbox): start a chat, see recent ones. */
export function ProjectHome() {
  const scope = useUI((s) => s.scope);
  const projectId = scope.kind === "project" ? scope.id : null;
  const project = useLiveQuery(() => (projectId ? db.projects.get(projectId) : undefined), [projectId]);
  const recent =
    useLiveQuery(
      async () =>
        (projectId ? await db.chats.where("projectId").equals(projectId).toArray() : await db.chats.filter((c) => c.projectId === null).toArray())
          .filter((c) => !c.archived)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 12),
      [projectId],
    ) ?? [];
  const ui = useUI.getState;

  return (
    <div className="home">
      <div className="home-inner">
        <h1>
          {project ? (
            <>
              <span className="proj-dot big" style={{ background: project.color }} /> {project.name}
            </>
          ) : (
            "Inbox"
          )}
        </h1>
        <p className="muted">
          {project
            ? project.description || "Set instructions and add knowledge files in the panel on the right. Every chat here gets them."
            : "Quick chats that don't belong to a project yet. Create a project in the sidebar to give chats shared instructions and files."}
        </p>
        <Composer
          draftKey={`home:${projectId ?? "inbox"}`}
          busy={false}
          autoFocus
          placeholder={project ? `Start a chat in ${project.name}…` : "Start a chat…"}
          onSend={async (text, attachments) => {
            const id = await createChat({ projectId });
            ui().openChat(id);
            sendMessage(id, text, attachments);
          }}
        />
        {recent.length > 0 && (
          <>
            <h3 className="home-sub">Recent</h3>
            <div className="recent-grid">
              {recent.map((c) => (
                <button key={c.id} className="recent-card" onClick={() => ui().openChat(c.id)}>
                  <div className="recent-title">{c.title}</div>
                  <div className="muted small">
                    {new Date(c.updatedAt).toLocaleDateString()} {c.tags.map((t) => `#${t}`).join(" ")}
                  </div>
                </button>
              ))}
            </div>
          </>
        )}
        <div className="shortcuts muted small">
          <kbd>{MOD} K</kbd> search · <kbd>{MOD} N</kbd> new chat · <kbd>{MOD} \</kbd> sidebar · <kbd>{MOD} .</kbd> project panel ·{" "}
          <kbd>{MOD} ,</kbd> settings
        </div>
      </div>
    </div>
  );
}
