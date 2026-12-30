import React from "react";
import ReactDOM from "react-dom/client";
import "./fonts.css";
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
