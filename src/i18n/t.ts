// The one translation function of the UI, so that the rule for filling in
// placeholders lives in one place: it reads the text from en.json and fills
// in placeholders such as `{host}`.
import en from "./en.json";

export type TranslationKey = keyof typeof en;

const PLACEHOLDER = /\{(\w+)\}/g;

/** The text for `key`; with `params`, the placeholders are filled in ONE
 * pass. A value put in is not searched again: a host name such as
 * `lab{message}` stays as it is instead of taking in the reason a second
 * time. The replacement runs through a callback so that `$&` or `$1` in a
 * value stay literal. A placeholder without an own entry in `params` stays;
 * the check is `hasOwnProperty` rather than `in`, so that `{constructor}` is
 * not filled from the prototype, and not `Object.hasOwn`, which `lib` ES2020
 * does not have. */
export function t(key: TranslationKey, params?: Record<string, string>): string {
  const template = en[key];
  if (!params) return template;
  return template.replace(PLACEHOLDER, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}
