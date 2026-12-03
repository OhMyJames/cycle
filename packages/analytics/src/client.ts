import { EVENTS, type EventName, type EventProps, isEventName } from "./events.ts";

export type Sink = {
  capture(message: {
    distinctId: string;
    event: string;
    properties: Record<string, unknown>;
  }): void;
  shutdown(): Promise<void>;
};

export type Analytics = {
  track<N extends EventName>(name: N, props: EventProps<N>): void;
  trackUnchecked(name: string, props: unknown): boolean;
  readonly enabled: boolean;
  setEnabled(enabled: boolean): void;
  release(send: boolean): void;
  shutdown(): Promise<void>;
};

export type AnalyticsOptions = {
  sink: Sink;
  distinctId: string;
  enabled: boolean;
  held?: boolean;
  context: { app_version: string; platform: string; arch: string };
  sessionId?: string;
  onDrop?: (name: string, reason: string) => void;
};

const MAX_HELD = 200;

type Message = Parameters<Sink["capture"]>[0];

export const createAnalytics = (options: AnalyticsOptions): Analytics => {
  let enabled = options.enabled;
  let held = options.held === true;
  const queue: Message[] = [];
  const capture = (message: Message): void => {
    if (held) {
      if (queue.length < MAX_HELD) queue.push(message);
      return;
    }
    options.sink.capture(message);
  };
  const send = (name: string, props: unknown): boolean => {
    if (!enabled) return false;
    if (!isEventName(name)) {
      options.onDrop?.(name, "not in the dictionary");
      return false;
    }
    const parsed = EVENTS[name].safeParse(props);
    if (!parsed.success) {
      options.onDrop?.(name, parsed.error.issues.map((i) => i.message).join("; "));
      return false;
    }
    try {
      capture({
        distinctId: options.distinctId,
        event: name,
        properties: {
          ...parsed.data,
          ...options.context,
          ...(options.sessionId !== undefined ? { $session_id: options.sessionId } : {}),
          $geoip_disable: true,
        },
      });
      return true;
    } catch (error) {
      options.onDrop?.(name, error instanceof Error ? error.message : String(error));
      return false;
    }
  };
  return {
    track: (name, props) => void send(name, props),
    trackUnchecked: send,
    get enabled() {
      return enabled;
    },
    setEnabled(value) {
      enabled = value;
    },
    release(send) {
      held = false;
      const waiting = queue.splice(0);
      if (!send) return;
      try {
        for (const message of waiting) options.sink.capture(message);
      } catch (error) {
        options.onDrop?.("held events", error instanceof Error ? error.message : String(error));
      }
    },
    shutdown: () => options.sink.shutdown().catch(() => undefined),
  };
};

export const noAnalytics: Analytics = {
  track: () => {},
  trackUnchecked: () => false,
  enabled: false,
  setEnabled: () => {},
  release: () => {},
  shutdown: async () => {},
};
