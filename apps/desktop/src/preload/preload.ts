import { API_METHODS, type AppEvent, channel, EVENT_CHANNEL, PORT_CHANNEL } from "@cycle/ui/api";
import { contextBridge, ipcRenderer } from "electron";

const bridge: Record<string, unknown> = {};
for (const method of API_METHODS) {
  bridge[method] = (...args: unknown[]) => ipcRenderer.invoke(channel(method), ...args);
}
bridge.onEvent = (listener: (event: AppEvent) => void) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = (event: MessageEvent<AppEvent>) => listener(event.data);
  port1.start();
  ipcRenderer.postMessage(PORT_CHANNEL, null, [port2]);
  const handler = (_event: unknown, payload: AppEvent) => listener(payload);
  ipcRenderer.on(EVENT_CHANNEL, handler);
  return () => {
    port1.onmessage = null;
    port1.close();
    ipcRenderer.removeListener(EVENT_CHANNEL, handler);
  };
};

contextBridge.exposeInMainWorld("cycle", bridge);
