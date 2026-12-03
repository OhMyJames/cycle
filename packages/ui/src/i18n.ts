export type Message = string | ({ other: string } & Partial<Record<Intl.LDMLPluralRule, string>>);
export type Messages = Readonly<Record<string, Message>>;
export type Params = Readonly<Record<string, string | number>>;

export const SOURCE_LOCALE = "en-US";

const fill = (text: string, params: Params | undefined, numbers: Intl.NumberFormat): string =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = params?.[name];
    if (value === undefined) return whole;
    return typeof value === "number" ? numbers.format(value) : value;
  });

export type Translator = {
  readonly locale: string;
  t: (key: string, params?: Params & { count?: number }) => string;
  number: (value: number, options?: Intl.NumberFormatOptions) => string;
  list: (items: readonly string[]) => string;
  date: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
};

export const createTranslator = (
  locale: string,
  messages: Messages,
  source: Messages = messages,
): Translator => {
  const numbers = new Intl.NumberFormat(locale);
  const plural = new Intl.PluralRules(locale);
  const t: Translator["t"] = (key, params) => {
    const message = messages[key] ?? source[key];
    if (message === undefined) return key;
    if (typeof message === "string") return fill(message, params, numbers);
    const form = params?.count === undefined ? "other" : plural.select(params.count);
    return fill(message[form] ?? message.other, params, numbers);
  };
  return {
    locale,
    t,
    number: (value, options) => new Intl.NumberFormat(locale, options).format(value),
    list: (items) =>
      new Intl.ListFormat(locale, { type: "conjunction", style: "long" }).format(items),
    date: (value, options) => new Intl.DateTimeFormat(locale, options).format(value),
  };
};
