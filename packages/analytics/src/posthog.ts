import { PostHog } from "posthog-node";
import type { Sink } from "./client.ts";

const SHUTDOWN_MS = 2000;

export const posthogSink = (options: { apiKey: string; host: string }): Sink => {
  const client = new PostHog(options.apiKey, {
    host: options.host,
    flushAt: 20,
    flushInterval: 10_000,
    disableGeoip: true,
    enableExceptionAutocapture: false,
  });
  client.on("error", () => {});
  return {
    capture: (message) =>
      client.capture({ ...message, options: { process_person_profile: false } }),
    shutdown: () => client.shutdown(SHUTDOWN_MS),
  };
};
