import { listenerSet } from "./listeners.ts";

export type CodeThemeId = "github" | "github-high-contrast" | "vscode" | "one" | "catppuccin";

export const CODE_THEMES: readonly {
  id: CodeThemeId;
  label: string;
  themes: readonly [string, string];
}[] = [
  { id: "github", label: "GitHub", themes: ["github-light-default", "github-dark-default"] },
  {
    id: "github-high-contrast",
    label: "GitHub high contrast",
    themes: ["github-light-high-contrast", "github-dark-high-contrast"],
  },
  { id: "vscode", label: "VS Code", themes: ["light-plus", "dark-plus"] },
  { id: "one", label: "One", themes: ["one-light", "one-dark-pro"] },
  { id: "catppuccin", label: "Catppuccin", themes: ["catppuccin-latte", "catppuccin-mocha"] },
];

export const DEFAULT_CODE_THEME: CodeThemeId = "github";
export const CODE_THEME_KEY = "cycle-code-theme";

const isCodeThemeId = (value: unknown): value is CodeThemeId =>
  CODE_THEMES.some((theme) => theme.id === value);

export type Storage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export const createCodeThemeStore = (storage: Storage | undefined) => {
  const listeners = listenerSet();
  let current: CodeThemeId = DEFAULT_CODE_THEME;
  try {
    const saved = storage?.getItem(CODE_THEME_KEY);
    if (isCodeThemeId(saved)) current = saved;
  } catch {}
  return {
    get: (): CodeThemeId => current,
    set: (id: CodeThemeId): void => {
      if (id === current) return;
      current = id;
      try {
        storage?.setItem(CODE_THEME_KEY, id);
      } catch {}
      listeners.emit();
    },
    subscribe: listeners.subscribe,
  };
};

export const codeTheme = createCodeThemeStore(
  typeof localStorage === "undefined" ? undefined : localStorage,
);

export const themesOf = (id: CodeThemeId): readonly [string, string] =>
  CODE_THEMES.find((theme) => theme.id === id)?.themes ?? [
    "github-light-default",
    "github-dark-default",
  ];
