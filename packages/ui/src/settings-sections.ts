export const SETTINGS_SECTIONS = [
  "general",
  "appearance",
  "locations",
  "environments",
  "vault",
  "shortcuts",
  "subscriptions",
  "api_keys",
  "team",
  "harness",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
