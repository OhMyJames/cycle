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
    if (old === undefined) return;
    this.#held.delete(key);
    try {
      old.close?.();
    } catch {}
  }

  show(host: NotificationHost, key: string, content: () => NotificationContent, open: () => void) {
    const window = host.window();
    if (window === undefined || window.isDestroyed() || window.isFocused()) return false;
    if (!host.supported()) return undefined;
    this.dismiss(key);
    const notification = host.create(content());
    this.#held.set(key, notification);
    const release = () => {
      if (this.#held.get(key) === notification) this.#held.delete(key);
    };
    notification.on("close", release);
    notification.on("failed", release);
    notification.on("click", () => {
      release();
      const target = host.window();
      if (target === undefined || target.isDestroyed()) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      host.activate();
      open();
    });
    notification.show();
    return true;
  }
}
