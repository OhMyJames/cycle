export type NotifyWindow = {
  isFocused(): boolean;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};
type NotificationLike = {
  show(): void;
  close?(): void;
  on(event: "click" | "close" | "failed", listener: () => void): unknown;
};
type NotificationContent = { title: string; subtitle?: string; body: string };
export type NotificationHost = {
  window: () => NotifyWindow | undefined;
  supported: () => boolean;
  create: (options: NotificationContent) => NotificationLike;
  activate: () => void;
};

export class BackgroundNotifications {
  readonly #held = new Map<string, NotificationLike>();
  get size(): number {
    return this.#held.size;
  }
  dismiss(key: string): void {
    const old = this.#held.get(key);
    if (!old) return;
    this.#held.delete(key);
    try {
      old.close?.();
    } catch {}
  }
  show(host: NotificationHost, key: string, content: () => NotificationContent, open: () => void) {
    const w = host.window();
    if (!w || w.isDestroyed() || w.isFocused()) return false;
    if (!host.supported()) return undefined;
    this.dismiss(key);
    const n = host.create(content());
    this.#held.set(key, n);
    const release = () => {
      if (this.#held.get(key) === n) this.#held.delete(key);
    };
    n.on("close", release);
    n.on("failed", release);
    n.on("click", () => {
      release();
      const t = host.window();
      if (!t || t.isDestroyed()) return;
      if (t.isMinimized()) t.restore();
      t.show();
      t.focus();
      host.activate();
      open();
    });
    n.show();
    return true;
  }
}
