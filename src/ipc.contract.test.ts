// @vitest-environment node

// The contract between frontend and backend: every `invoke(...)` call in the
// production sources under `src/` names a `#[tauri::command]` from
// `src-tauri/src`, and its arguments fit that command's parameters. Tauri
// expects the parameter names in camelCase (`host_id` -> `hostId`), and
// parameters Tauri fills in itself (`State`, `AppHandle`, windows) do not come
// from the frontend. An `Option<...>` may be missing, every other parameter
// must be there, and every argument must exist as a parameter on the Rust
// side.
//
// The frontend tests replace `invoke` with mocks, so they do not notice a
// renamed command or parameter; it shows only when the app runs. This test
// reads both sides as source text, without building Rust.
// `src-tauri/tests/capabilities_acl.rs` keeps the list of registered commands
// (`generate_handler!` in `lib.rs`) in step with the ACL; here the list is a
// cross-check that the parsing found every command.

// `node:fs`, `node:path` and `process` come from Node, and the type check of
// `src/` (tsconfig.json) loads no Node types: the same pattern as in
// `source-hygiene.test.ts`.
// @ts-expect-error 'node:fs' is a Node module without types here, see the comment above
import { readdirSync, readFileSync } from "node:fs";
// @ts-expect-error 'node:path' is a Node module without types here, see the comment above
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// @ts-expect-error 'process' is a Node global without types here, see the comment above
const ROOT: string = process.cwd();

interface RustCommand {
  name: string;
  file: string;
  /** camelCase name -> required parameter? */
  params: Map<string, boolean>;
}

interface InvokeCall {
  file: string;
  line: number;
  name: string;
  /** The keys written out in the argument object. */
  keys: string[];
  /** Keys from `...` spreads: they may be missing. */
  spreadKeys: string[];
  /** What could not be read (no object literal, an unknown spread). */
  unreadable: string[];
}

/** Types Tauri fills in itself; they never come from the frontend. */
const INJECTED = /^(?:tauri::)?(?:State|AppHandle|Window|WebviewWindow|Webview)\b/;

const camel = (snake: string): string => snake.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

function rustFiles(): Array<{ file: string; text: string }> {
  const root = path.join(ROOT, "src-tauri/src");
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".rs"));
  return files.map((file) => ({ file, text: readFileSync(path.join(root, file), "utf-8") as string }));
}

/** Splits at top-level commas, not inside `<...>`, `(...)`, `[...]`. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "<" || ch === "(" || ch === "[") depth++;
    if (ch === ">" || ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

function rustCommands(): RustCommand[] {
  const commands: RustCommand[] = [];
  for (const { file, text } of rustFiles()) {
    // Line by line instead of one regular expression over the whole file
    // (CodeQL js/redos). The attribute stands alone on its line; in comments
    // it stands in the middle of a sentence. Further attributes
    // (`#[allow(...)]`) and comment lines may follow before the `fn`.
    const lines = text.split("\n");
    const lineStarts: number[] = [];
    let offset = 0;
    for (const line of lines) {
      lineStarts.push(offset);
      offset += line.length + 1;
    }
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() !== "#[tauri::command]") continue;
      let j = i + 1;
      while (j < lines.length && /^\s*(?:#\[|\/\/)/.test(lines[j])) j++;
      const signature = /^\s*(?:pub(?:\([^)]*\))? )?(?:async )?fn (\w+)[^(]*\(/.exec(lines[j] ?? "");
      if (!signature) throw new Error(`${file}:${i + 1}: #[tauri::command] without a readable fn line`);
      // The parameter list up to the matching parenthesis.
      const start = lineStarts[j] + signature[0].length;
      let depth = 1;
      let end = start;
      while (depth > 0 && end < text.length) {
        if (text[end] === "(") depth++;
        if (text[end] === ")") depth--;
        end++;
      }
      const params = new Map<string, boolean>();
      for (const param of splitTopLevel(text.slice(start, end - 1))) {
        const colon = param.indexOf(":");
        const name = param.slice(0, colon).replace(/^mut\s+/, "").trim();
        const type = param.slice(colon + 1).trim();
        if (INJECTED.test(type)) continue;
        params.set(camel(name), !type.startsWith("Option<"));
      }
      commands.push({ name: signature[1], file, params });
    }
  }
  return commands;
}

/** The names in `tauri::generate_handler![...]` (`lib.rs`). */
function registeredCommands(): string[] {
  const lib = readFileSync(path.join(ROOT, "src-tauri/src/lib.rs"), "utf-8") as string;
  const start = lib.indexOf("generate_handler![") + "generate_handler![".length;
  const list = lib.slice(start, lib.indexOf("]", start));
  return list
    .split("\n")
    .map((line) => line.split("//")[0])
    .join("\n")
    .split(",")
    .map((entry) => entry.trim().split("::").pop()!)
    .filter((name) => name !== "");
}

/** The keys of the object literals an expression can yield. */
function literalKeys(node: ts.Node, source: ts.SourceFile): string[] {
  const keys: string[] = [];
  const visit = (inner: ts.Node): void => {
    if (ts.isObjectLiteralExpression(inner)) {
      for (const property of inner.properties) if (property.name) keys.push(property.name.getText(source));
      return;
    }
    ts.forEachChild(inner, visit);
  };
  visit(node);
  return keys;
}

/** A spread such as `...socketArg` or `...includeDefaultArg(hostId)`: the
 * name is resolved in the same file, as a constant with an initializer or as
 * a function whose `return`s yield object literals. */
function resolveSpread(expression: ts.Expression, source: ts.SourceFile): string[] | null {
  const name = ts.isIdentifier(expression)
    ? expression.text
    : ts.isCallExpression(expression) && ts.isIdentifier(expression.expression)
      ? expression.expression.text
      : null;
  if (name === null) return null;
  let keys: string[] | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      keys = literalKeys(node.initializer, source);
    } else if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body) {
      const found: string[] = [];
      const returns = (inner: ts.Node): void => {
        if (ts.isReturnStatement(inner) && inner.expression) found.push(...literalKeys(inner.expression, source));
        else if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, returns);
      };
      ts.forEachChild(node.body, returns);
      keys = found;
    } else {
      ts.forEachChild(node, visit);
    }
  };
  visit(source);
  return keys;
}

function invokeCalls(): InvokeCall[] {
  const root = path.join(ROOT, "src");
  const files = (readdirSync(root, { recursive: true }) as string[]).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"),
  );
  const calls: InvokeCall[] = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf-8") as string;
    if (!text.includes("invoke")) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "invoke") {
        const [first, second] = node.arguments;
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const call: InvokeCall = {
          file,
          line,
          name: first && ts.isStringLiteralLike(first) ? first.text : `<not a literal: ${first?.getText(source)}>`,
          keys: [],
          spreadKeys: [],
          unreadable: [],
        };
        if (second && !ts.isObjectLiteralExpression(second)) {
          call.unreadable.push(second.getText(source));
        } else if (second) {
          for (const property of second.properties) {
            if (ts.isSpreadAssignment(property)) {
              const keys = resolveSpread(property.expression, source);
              if (keys === null || keys.length === 0) call.unreadable.push(property.getText(source));
              else call.spreadKeys.push(...keys);
            } else if (property.name) {
              call.keys.push(property.name.getText(source));
            }
          }
        }
        calls.push(call);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return calls;
}

describe("IPC contract: invoke calls against the Tauri commands", () => {
  const commands = rustCommands();
  const byName = new Map(commands.map((command) => [command.name, command]));
  const calls = invokeCalls();

  it("finds every registered command and only those", () => {
    const registered = registeredCommands();
    expect(registered.length).toBeGreaterThan(20);
    expect(commands.map((command) => command.name).sort()).toEqual([...registered].sort());
  });

  it("every call names a command of the Rust side", () => {
    expect(calls.length).toBeGreaterThan(20);
    const unknown = calls
      .filter((call) => !byName.has(call.name))
      .map((call) => `${call.file}:${call.line} ${call.name}`);
    expect(unknown).toEqual([]);
  });

  // The test sees only calls through the name `invoke`. If a file calls a
  // command through another name or a property, the command is missing here
  // instead of staying unchecked without notice. A command without a call
  // from the frontend would need an exception with its reason.
  it("every registered command has a call that was read", () => {
    const invoked = new Set(calls.map((call) => call.name));
    expect(registeredCommands().filter((name) => !invoked.has(name))).toEqual([]);
  });

  it("the arguments fit the parameters", () => {
    const problems: string[] = [];
    for (const call of calls) {
      const command = byName.get(call.name);
      if (!command) continue;
      const at = `${call.file}:${call.line} ${call.name}`;
      for (const text of call.unreadable) problems.push(`${at}: cannot read ${text}`);
      for (const key of [...call.keys, ...call.spreadKeys]) {
        if (!command.params.has(key)) problems.push(`${at}: no parameter ${key}`);
      }
      for (const [param, required] of command.params) {
        if (required && !call.keys.includes(param)) problems.push(`${at}: missing ${param}`);
      }
    }
    expect(problems).toEqual([]);
  });

  // A cross-check of the parsing: required, optional and filled-in
  // parameters, a command with a further attribute, and both kinds of
  // spread.
  it("reads required, optional and filled-in parameters and spreads", () => {
    expect(Object.fromEntries(byName.get("create_session")!.params)).toEqual({ hostId: true, cwd: true, name: false });
    expect(byName.get("begin_connect")!.params.size).toBe(0);
    expect(byName.get("open_terminal")!.params.get("socket")).toBe(false);
    const spread = (name: string) => calls.filter((call) => call.name === name).flatMap((call) => call.spreadKeys);
    expect(spread("list_sessions")).toContain("includeDefault");
    expect(spread("close_terminal")).toContain("socket");
  });
});
