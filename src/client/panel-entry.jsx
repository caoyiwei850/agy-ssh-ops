import * as React from "react";
import { createRoot } from "react-dom/client";
import { PanelApp } from "./PanelApp.jsx";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(React.createElement(PanelApp));
}
