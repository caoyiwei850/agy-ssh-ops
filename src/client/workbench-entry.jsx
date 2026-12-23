import * as React from "react";
import { createRoot } from "react-dom/client";
import { WorkbenchApp } from "./WorkbenchApp.jsx";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(React.createElement(WorkbenchApp));
}
