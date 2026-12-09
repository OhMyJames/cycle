import { createRoot } from "react-dom/client";
import { createHttpWebBridge } from "./bridge.ts";
import { WebApp } from "./web-app.tsx";

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("./sw.js").catch(() => undefined);
  });
}

const root = document.getElementById("root");
if (!root) throw new Error("no #root");

const bridge = createHttpWebBridge();
createRoot(root).render(<WebApp bridge={bridge} autoSignIn />);
