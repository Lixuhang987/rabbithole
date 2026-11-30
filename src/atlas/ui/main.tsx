import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles.css";

const container = document.getElementById("root");
if (!container) throw new Error("Atlas root container #root not found");

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
