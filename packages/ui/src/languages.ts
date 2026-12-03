import type { LanguageChoice } from "./api.ts";
import { createTranslator, type Messages, SOURCE_LOCALE, type Translator } from "./i18n.ts";
import { enUS } from "./messages/en-US.ts";
import { zhCN } from "./messages/zh-CN.ts";

export type LanguageId = Exclude<LanguageChoice, "system">;

export const LANGUAGES: readonly { id: LanguageId; name: string; messages: Messages }[] = [
  { id: "en-US", name: "English", messages: enUS },
  { id: "zh-CN", name: "简体中文", messages: zhCN },
];

export const languageOfSystem = (locale: string): LanguageId => {
  const [language, ...rest] = locale.toLowerCase().split(/[-_]/);
  if (language !== "zh") return SOURCE_LOCALE;
  const traditional = rest.some((part) => ["hant", "tw", "hk", "mo"].includes(part));
  return traditional ? SOURCE_LOCALE : "zh-CN";
};

export const resolveLanguage = (choice: LanguageChoice, systemLocale: string): LanguageId =>
  choice === "system" ? languageOfSystem(systemLocale) : choice;

const translators = new Map<LanguageId, Translator>();

export const translatorFor = (id: LanguageId): Translator => {
  const known = translators.get(id);
  if (known !== undefined) return known;
  const messages = LANGUAGES.find((l) => l.id === id)?.messages ?? enUS;
  const made = createTranslator(id, messages, enUS);
  translators.set(id, made);
  return made;
};
