import { defineConfig, type Plugin } from "vite";
import { execSync } from "node:child_process";

const host = process.env.TAURI_DEV_HOST;

// The browsers Vite 6 built for by default ("modules"). Vite 7 and 8 default
// to "baseline-widely-available" (Safari 16 and newer). The app needs macOS
// 12.4 (WebKit of Safari 15.5) and Android System WebView 105, so this target
// lies below what it supports; raising it changes the helpers in the bundle
// and with them the license evidence (THIRD_PARTY_LICENSES.md).
const TARGET = ["es2020", "edge88", "firefox78", "chrome87", "safari14"];

// Vite 8 drops every comment when it minifies, license notices included. The
// JS keeps its legal comments through rolldown (`comments.legal`). For CSS,
// lightningcss keeps only a `/*!` comment at the very start of a file, so
// this plugin collects the CSS comments that name a copyright (xterm.css) and
// puts them at the start of each CSS file after minification, as `/*!`.
// `scripts/check-dist-notices.mjs` checks the result after every build.
function keepCssLicenseComments(): Plugin {
  // Per module, so that a rebuild in watch mode forgets a removed comment.
  const notices = new Map<string, string[]>();
  return {
    name: "aidevbridge:keep-css-license-comments",
    apply: "build",
    transform(code, id) {
      const [file, query = ""] = id.split("?");
      // `?raw`, `?url` and `?inline` imports are already JS here.
      if (!file.endsWith(".css") || /(^|&)(raw|url|inline)(&|=|$)/.test(query)) return null;
      const found = (code.match(/\/\*[\s\S]*?\*\//g) ?? [])
        .filter((comment) => /copyright/i.test(comment))
        .map((comment) => comment.replace(/^\/\*[*!]?/, "/*!"));
      if (found.length > 0) notices.set(id, found);
      else notices.delete(id);
      return null;
    },
    // `post`: after Vite's own CSS plugin has written every CSS file, also
    // the single one of `build.cssCodeSplit: false`. Sorted by module, so the
    // order does not depend on the order of the transforms. The header is
    // not part of the hash in the file name: a change to a notice alone
    // keeps the name.
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const ordered = [...notices].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const header = [...new Set(ordered.flatMap(([, found]) => found))].join("\n");
        if (header === "") return;
        for (const file of Object.values(bundle)) {
          if (file.type !== "asset" || !file.fileName.endsWith(".css")) continue;
          const source = typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
          file.source = `${header}\n${source}`;
        }
      },
    },
  };
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [keepCssLicenseComments()],
  build: {
    target: TARGET,
    rolldownOptions: {
      output: {
        comments: { legal: true },
        // Keep the terminal engine independent of app changes. Leave its
        // stylesheet in the main CSS file to preserve the cascade.
        codeSplitting: {
          groups: [{ name: "xterm", test: /[\\/]node_modules[\\/]@xterm[\\/]xterm[\\/]lib[\\/]/ }],
        },
      },
    },
  },
  // `__APP_VERSION__` and `__APP_COMMIT__`: global constants for
  // `src/version.ts` (declared in `src/globals.d.ts`). `vitest.config.ts`
  // sets the same names to fixed test values: tests do not load this file,
  // and `git rev-parse` would only make them depend on the environment.
  define: {
    __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? "0.0.0"),
    __APP_COMMIT__: JSON.stringify(
      (() => {
        try {
          return execSync("git rev-parse --short HEAD").toString().trim();
        } catch {
          return "unknown";
        }
      })(),
    ),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      //
      // `docs/` and `.superpowers/` are ignored too. They hold no frontend
      // source, but they do hold `.html` files (drafts, mockups), and a
      // change there makes Vite reload the whole page in the WebView. In a
      // running session that throws away the whole frontend state
      // (`AppState` from `src/state/app-state.ts` with its tiles and
      // terminals) WHILE the Rust backend keeps its hosts and open PTY
      // channels. Frontend and backend then drift apart, and the window
      // shows a state no user action can produce, which can pass for a bug.
      //
      // `target/` as well: `cargo` puts its build directory in the project
      // root (the workspace's `Cargo.toml` is there), NOT only under
      // `src-tauri/`, so the `src-tauri/**` exclusion does not cover it.
      // Vite tried to watch `aidevbridge_lib.dll` there, which the linker
      // holds during a build, and died with `EBUSY: resource busy or
      // locked`; the dev server did not even start.
      ignored: [
        "**/src-tauri/**",
        "**/target/**",
        "**/docs/**",
        "**/.superpowers/**",
      ],
    },
  },
}));
