// Version and commit come from Vite's `define` (`vite.config.ts`), so that no
// view has to read `package.json` or ask `git` itself; neither is reachable
// in the WebView at run time anyway. `vitest.config.ts` sets the same names
// to fixed test values, see `version.test.ts`.
export function appVersion(): string {
  return __APP_VERSION__;
}

export function appCommit(): string {
  return __APP_COMMIT__;
}

export function appVersionLine(): string {
  return `aidevbridge ${appVersion()} (${appCommit()})`;
}
