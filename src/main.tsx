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

// Dev-only handle for poking at UI state from the console or browser tests.
if (import.meta.env.DEV) {
  import("./lib/store").then(({ useUI }) => ((window as unknown as { __desk: unknown }).__desk = { useUI }));
}
