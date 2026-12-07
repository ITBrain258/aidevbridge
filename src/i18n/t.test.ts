import { describe, expect, it, vi } from "vitest";
import en from "./en.json";
import { t, type TranslationKey } from "./t";

// en.json has no text with `{constructor}` or `{toString}`; this test key
// adds one to the real texts without changing en.json.
const PROTOTYPE_KEY = "test.prototypePlaceholders" as TranslationKey;
vi.mock("./en.json", async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, string> }>();
  return {
    default: { ...actual.default, "test.prototypePlaceholders": "{constructor} {toString} {hasOwnProperty} {label}" },
  };
});

describe("t", () => {
  it("returns the text unchanged without params, placeholders included", () => {
    expect(t("connect.error")).toBe(en["connect.error"]);
    expect(t("connect.error")).toBe("Couldn't connect to {host}: {message}");
  });

  it("fills in the values", () => {
    expect(t("connect.error", { host: "lab", message: "timed out" })).toBe("Couldn't connect to lab: timed out");
  });

  // One pass: a value put in is not replaced again.
  it("leaves a value with '{message}' as it is", () => {
    expect(t("connect.error", { host: "{message}", message: "timed out" })).toBe(
      "Couldn't connect to {message}: timed out",
    );
    expect(t("connect.error", { host: "lab{message}", message: "timed out" })).toBe(
      "Couldn't connect to lab{message}: timed out",
    );
  });

  it("puts in '$&' and '$1' literally", () => {
    expect(t("connect.error", { host: "$&", message: "$1 $$ $'" })).toBe("Couldn't connect to $&: $1 $$ $'");
  });

  it("leaves a placeholder without a value as it is", () => {
    expect(t("connect.error", { host: "lab" })).toBe("Couldn't connect to lab: {message}");
    expect(t("connect.error", { other: "x" })).toBe("Couldn't connect to {host}: {message}");
  });

  // Only own entries count: every object has `constructor` and `toString`
  // through its prototype, yet such a placeholder stays as long as `params`
  // does not name it itself.
  it("does not fill placeholders such as '{constructor}' from the prototype", () => {
    expect(t(PROTOTYPE_KEY, { label: "x" })).toBe("{constructor} {toString} {hasOwnProperty} x");
    expect(t(PROTOTYPE_KEY, { constructor: "c", label: "x" })).toBe("c {toString} {hasOwnProperty} x");
  });
});
