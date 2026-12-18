import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/plus-jakarta-sans/400.css";
import "@fontsource/plus-jakarta-sans/500.css";
import "@fontsource/plus-jakarta-sans/600.css";
import "@fontsource/plus-jakarta-sans/700.css";
import "@fontsource/plus-jakarta-sans/800.css";
import App from "./App";
import { StandaloneDownloadDialog } from "./StandaloneDownloadDialog";
import "./olive-sand.css";

const isStandaloneDownloadDialog =
  new URLSearchParams(window.location.search).get("view") === "download-dialog";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {isStandaloneDownloadDialog ? <StandaloneDownloadDialog /> : <App />}
  </React.StrictMode>,
);
