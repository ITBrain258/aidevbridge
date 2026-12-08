import { configDefaults, defineConfig } from "vitest/config";

// Separate from `vite.config.ts`: its `server.port` and `strictPort` are for
// `tauri dev` (the fixed port 1420) and are neither needed nor wanted in
// tests, and its `define` runs `git rev-parse` (see below). `environment:
// "jsdom"` gives the frontend tests a `document` and a `window` without
// `tauri dev` ever having to run.
export default defineConfig({
  // At the top level, not under `test`: `define` is a Vite option (vitest
  // hands its configuration on to Vite), not one vitest reads itself. Fixed
  // values instead of the `git rev-parse` of `vite.config.ts`: tests need no
  // real HEAD of the repository, see `src/version.test.ts`.
  define: {
    __APP_VERSION__: '"0.0.0-test"',
    __APP_COMMIT__: '"test"',
  },
  test: {
    environment: "jsdom",
    // From Node 25 on, Node exposes a global `localStorage` by default (the
    // flag `--experimental-webstorage` has been on since Node 25), but without
    // `--localstorage-file` it does not work: every access throws. That
    // descriptor is on `globalThis` BEFORE vitest copies jsdom's `window`
    // properties over, and it hides jsdom's real `Storage` instance:
    // `localStorage` in a test reached Node's broken stub instead of jsdom's
    // implementation. `test.env` sets `NODE_OPTIONS` in the environment of
    // the workers before the worker process starts and reads the variable;
    // an `execArgv` under `poolOptions` did not take effect (checked).
    //
    // APPENDED rather than set: a `NODE_OPTIONS` from the environment (CI,
    // `--max-old-space-size`, a debugger) would otherwise be lost without
    // notice. The flag exists only from Node 22.4 on; an older runtime does
    // not know it and aborts the worker at start. `package.json` requires
    // Node 24.15 or newer, but not 25, anyway (`engines.node`, as in
    // CONTRIBUTING.md; `scripts/release-windows-artifacts.mjs` checks for 24
    // or newer). On Node 24 web storage is still off, and the flag changes
    // nothing.
    env: {
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        "--no-experimental-webstorage",
      ]
        .filter(Boolean)
        .join(" "),
    },
    // `.claude/worktrees/` lies INSIDE the project directory (that is where
    // the worktree tool puts them, and `.gitignore` covers them). Vitest's
    // default search would find a worktree's test files too, and every test
    // file would run twice.
    //
    // Harmless while both sides pass, but misleading: the test count no
    // longer belongs to the tree one stands in, and a failure in a worktree
    // turns the run on `main` red. It also doubles the run time.
    //
    // `configDefaults.exclude` is kept, because an `exclude` list of our own
    // REPLACES the defaults instead of adding to them: `node_modules/` and
    // `dist/` would fall back into the search.
    //
    // `scripts/*.test.mjs` use `node:test`, not vitest; vitest reported them
    // as "No test suite found" and `npm test` failed. They run through `npm
    // run test:scripts`.
    exclude: [...configDefaults.exclude, "**/.claude/**", "scripts/**"],
    // Vitest's built-in `CSSEnablerPlugin` turns EVERY import whose id
    // matches `.css` (followed by the end or `?`) into `export default ""` by
    // default, `?raw` imports included, because the check looks at the file
    // extension, not the query. `import css from "./styles.css?raw"` in
    // `styles.test.ts` got an empty string (`css.length === 0`), while
    // Vite's own pipeline (reproduced outside vitest with `ssrLoadModule`)
    // delivers the real content. `include` enables only `?raw` imports, not
    // all CSS imports: `views/capacity-errors.contract.test.ts` loads the
    // real `./terminal` through `./grid`, and `terminal.ts` imports
    // `@xterm/xterm/css/xterm.css`. Only `terminal.test.ts` mocks that import
    // away; a global `css: true` would send it through the real pipeline
    // there.
    css: { include: [/\?raw\b/] },
  },
});
