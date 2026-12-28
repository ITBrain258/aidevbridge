// Use the same order as the application. jsdom cannot resolve imports from
// an inline style element, and tests inspect unminified token definitions.
// @ts-expect-error Node built-ins are available only in the test runner.
import { readFileSync } from "node:fs";

const load = (file: string): string => readFileSync("src/" + file, "utf8");
export const appCss = load("styles.css").replace(
  /^@import "\.\/(styles\/[a-z-]+\.css)";$/gm,
  (_, file: string) => load(file),
);
