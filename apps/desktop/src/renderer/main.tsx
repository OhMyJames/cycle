import type { CycleBridge } from "@cycle/ui";
import { App, StoreProvider } from "@cycle/ui/react";
import { AppStore } from "@cycle/ui/store";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { completeBridge } from "./bridge.ts";

declare global {
  interface Window {
    cycle: CycleBridge;
  }
}

const { bridge, missing } = completeBridge(window.cycle);
if (missing.length > 0) console.info(`[interface] this app lacks ${missing.join(", ")}`);

document.documentElement.dataset.platform = /Mac/.test(navigator.userAgent) ? "darwin" : "other";

function Booted() {
  useEffect(() => {
    void bridge.interfaceBooted().catch(() => undefined);
  }, []);
  return null;
}

const store = new AppStore(bridge);
const root = document.getElementById("root");
if (root === null) throw new Error("no #root");
createRoot(root).render(
  <StoreProvider store={store}>
    <App />
    <Booted />
  </StoreProvider>,
);
void store.start();
