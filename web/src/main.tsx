import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./index.css";
import inter400 from "@fontsource/inter/files/inter-latin-400-normal.woff2?url";
import inter500 from "@fontsource/inter/files/inter-latin-500-normal.woff2?url";
import mono400 from "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2?url";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";

// Fetch the three faces the first screen uses right away, alongside the stylesheet.
for (const href of [inter400, inter500, mono400]) {
  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "font";
  link.type = "font/woff2";
  link.crossOrigin = "anonymous";
  link.href = href;
  document.head.append(link);
}

// Render only once the real faces are ready, so no reader ever sees the system fallback (Segoe UI and
// Consolas on Windows). A network that never delivers them costs at most 1.5 s before the fallback is used.
const FACES = ['400 13px "Inter"', '500 13px "Inter"', '600 13px "Inter"', '400 13px "JetBrains Mono"', '500 13px "JetBrains Mono"'];
await Promise.race([Promise.all(FACES.map((face) => document.fonts.load(face))).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 1500))]);

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing #root element in index.html");

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
