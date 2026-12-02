import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "highlight.js/styles/github-dark.css";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Project mode: pick up approval requests from orchestrators and workers (desktop app only).
if ("__TAURI_INTERNALS__" in window) {
  import("./lib/orchestraRun").then((m) => m.startApprovalPolling());
  import("./lib/updates").then((m) => m.startUpdateChecks());
}

// Dev-only handle for poking at UI state from the console or browser tests.
if (import.meta.env.DEV) {
  import("./lib/store").then(({ useUI }) => ((window as unknown as { __desk: unknown }).__desk = { useUI }));
}
