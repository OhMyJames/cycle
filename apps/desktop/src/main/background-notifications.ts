/** What of a window this needs. */
export type NotifyWindow = {
  isFocused(): boolean;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};

/** What of Electron's Notification this needs. */
type NotificationLike = {
  show(): void;
  /** Takes the notification back from the notification center. */
  close?(): void;
  on(event: "click" | "close" | "failed", listener: () => void): unknown;
};

type NotificationContent = { title: string; subtitle?: string; body: string };

export type NotificationHost = {
  window: () => NotifyWindow | undefined;
  /** Whether the system can show notifications at all. */
  supported: () => boolean;
  create: (options: NotificationContent) => NotificationLike;
  /** Brings the whole app forward (on a Mac, a window shown is not enough while another app is in front). */
  activate: () => void;
};

/**
 * Electron needs a strong reference until the notification is clicked, closed or fails. They are held by key: a new
 * notification for a key closes and replaces the old one, and `dismiss` takes one back.
 */
export class BackgroundNotifications {
  readonly #held = new Map<string, NotificationLike>();

  get size(): number {
    return this.#held.size;
  }

  /** Closes the notification of `key`, if one is shown, and lets go of it. */
  dismiss(key: string): void {
    const old = this.#held.get(key);
    if (old === undefined) return;
    this.#held.delete(key);
    try {
      old.close?.();
    } catch {
      // Already gone from the notification center.
    }
  }

  /** False lets the caller retry when the window is no longer in front. Undefined means unsupported. */
  show(host: NotificationHost, key: string, content: () => NotificationContent, open: () => void) {
    const window = host.window();
    if (window === undefined || window.isDestroyed() || window.isFocused()) return false;
    if (!host.supported()) return undefined;
    this.dismiss(key);
    const notification = host.create(content());
    this.#held.set(key, notification);
    // A replaced notification's late "close" must not let go of the one that replaced it.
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
