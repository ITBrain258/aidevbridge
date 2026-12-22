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
// An argument whose type is a struct of this repository is compared in the
// same way with the fields of that struct. They keep their Rust names unless
// serde renames them (`key_path`, not `keyPath`), and serde drops an unknown
// field without an error.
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
// @ts-expect-error no Node types in src/, see the comment above
import { readdirSync, readFileSync } from "node:fs";
// @ts-expect-error no Node types in src/, see the comment above
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// @ts-expect-error no Node types in src/, see the comment above
const ROOT: string = process.cwd();

/** A parameter of a command or a field of a struct. */
interface RustMember {
  type: string;
  required: boolean;
}

interface RustCommand {
  name: string;
  file: string;
  /** By their camelCase names. */
  params: Map<string, RustMember>;
}

interface ObjectArgument {
  /** The keys written out, with their values. */
  keys: Map<string, ts.Node>;
  /** Keys from `...` spreads: they may be missing. */
  spreadKeys: string[];
  /** What could not be read (no object literal, an unknown spread). */
  unreadable: string[];
}

interface InvokeCall extends ObjectArgument {
  file: string;
  line: number;
  name: string;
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
      if (!/^#\[tauri::command(\(async\))?\]$/.test(lines[i].trim())) continue;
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
      const params = new Map<string, RustMember>();
      for (const param of splitTopLevel(text.slice(start, end - 1))) {
        const colon = param.indexOf(":");
        const name = param.slice(0, colon).replace(/^mut\s+/, "").trim();
        const type = param.slice(colon + 1).trim();
        if (INJECTED.test(type)) continue;
        params.set(camel(name), { type, required: !type.startsWith("Option<") });
      }
      commands.push({ name: signature[1], file, params });
    }
  }
  return commands;
}

/** The `#[serde(...)]` entries among the attributes in `text`. */
function serdeEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [, list] of text.matchAll(/#\[serde\(([^\]]*)\)\]/g)) {
    for (const entry of splitTopLevel(list)) {
      const [key, value = ""] = entry.replace(/"/g, "").split(" = ");
      const known =
        key === "rename_all"
          ? value === "camelCase"
          : ["default", "rename", "deserialize_with"].includes(key);
      if (!known) throw new Error(`cannot read #[serde(${entry})]`);
      entries.set(key, value);
    }
  }
  return entries;
}

/** The fields of the top-level struct `name` in a Rust source text, by the
 * names serde reads. */
function structFields(text: string, name: string): Map<string, RustMember> {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^(?:pub(?:\([^)]*\))? )?struct (\w+) \{$/.exec(line)?.[1] === name);
  const end = lines.indexOf("}", start);
  if (start === -1 || end === -1) throw new Error(`cannot read struct ${name}`);
  const code = (from: number, to: number): string =>
    lines.slice(from, to).filter((line) => !line.trim().startsWith("//")).join("\n");
  // The attributes of the struct reach up to the empty line above it.
  const container = serdeEntries(code(lines.lastIndexOf("", start) + 1, start));
  const fields = new Map<string, RustMember>();
  for (const part of splitTopLevel(code(start + 1, end))) {
    const field = /^((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))? )?(\w+): ([^]+)$/.exec(part);
    if (!field) throw new Error(`struct ${name}: cannot read ${part}`);
    const [, attributes, rustName, type] = field;
    const own = serdeEntries(attributes);
    // With `deserialize_with`, serde no longer lets an `Option` be missing.
    const mayBeMissing =
      own.has("default") || container.has("default") || (type.startsWith("Option<") && !own.has("deserialize_with"));
    const renamed = container.get("rename_all") === "camelCase" ? camel(rustName) : rustName;
    fields.set(own.get("rename") ?? renamed, { type, required: !mayBeMissing });
  }
  return fields;
}

/** The name of each top-level struct -> the source texts that declare one. */
function structSources(): Map<string, string[]> {
  const sources = new Map<string, string[]>();
  for (const { text } of rustFiles()) {
    for (const [, name] of text.matchAll(/^(?:pub(?:\([^)]*\))? )?struct (\w+)/gm)) {
      sources.set(name, [...(sources.get(name) ?? []), text]);
    }
  }
  return sources;
}

/** The fields of the struct that `type` names, also inside `Option<...>`;
 * `null` when it names none of this repository. */
function structOf(type: string, sources: Map<string, string[]>): Map<string, RustMember> | null {
  const name = type.match(/\w+/g)?.find((word) => sources.has(word));
  if (!name) return null;
  const [text, ...others] = sources.get(name)!;
  if (others.length > 0) throw new Error(`more than one struct ${name}`);
  return structFields(text, name);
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

/** The keys of the object literal an expression yields, for a condition those
 * of both sides; `null` when it can yield anything else. */
function literalKeys(node: ts.Expression, source: ts.SourceFile): string[] | null {
  if (ts.isParenthesizedExpression(node)) return literalKeys(node.expression, source);
  if (ts.isConditionalExpression(node)) {
    const sides = [node.whenTrue, node.whenFalse].map((side) => literalKeys(side, source));
    return sides.every((side) => side !== null) ? sides.flat() : null;
  }
  if (!ts.isObjectLiteralExpression(node) || node.properties.some(ts.isSpreadAssignment)) return null;
  return node.properties.map((property) => property.name!.getText(source));
}

/** A spread such as `...socketArg` or `...includeDefaultArg(hostId)`: the
 * name is resolved in the same file, as a constant with an initializer or as
 * a function whose `return`s yield object literals. A spread in parentheses,
 * `...(condition ? {} : { key })`, holds its literals itself. */
function resolveSpread(expression: ts.Expression, source: ts.SourceFile): string[] | null {
  if (ts.isParenthesizedExpression(expression)) return literalKeys(expression, source);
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
      const found: Array<string[] | null> = [];
      const returns = (inner: ts.Node): void => {
        if (ts.isReturnStatement(inner) && inner.expression) found.push(literalKeys(inner.expression, source));
        else if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, returns);
      };
      ts.forEachChild(node.body, returns);
      keys = found.every((side) => side !== null) ? found.flat() : null;
    } else {
      ts.forEachChild(node, visit);
    }
  };
  visit(source);
  return keys;
}

function readObject(node: ts.Node, source: ts.SourceFile): ObjectArgument {
  const object: ObjectArgument = { keys: new Map(), spreadKeys: [], unreadable: [] };
  if (!ts.isObjectLiteralExpression(node)) {
    object.unreadable.push(node.getText(source));
    return object;
  }
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) {
      const keys = resolveSpread(property.expression, source);
      if (keys === null || keys.length === 0) object.unreadable.push(property.getText(source));
      else object.spreadKeys.push(...keys);
    } else if (property.name) {
      const value = ts.isPropertyAssignment(property) ? property.initializer : property.name;
      object.keys.set(property.name.getText(source), value);
    }
  }
  return object;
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
        calls.push({
          file,
          line,
          name: first && ts.isStringLiteralLike(first) ? first.text : `<not a literal: ${first?.getText(source)}>`,
          ...(second ? readObject(second, source) : { keys: new Map(), spreadKeys: [], unreadable: [] }),
        });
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
  const structs = structSources();

  /** Compares the arguments of a call with the parameters of its command,
   * and an object among them with the fields of its struct. */
  function compare(object: ObjectArgument, members: Map<string, RustMember>, at: string): string[] {
    const problems = object.unreadable.map((text) => `${at}: cannot read ${text}`);
    for (const key of [...object.keys.keys(), ...object.spreadKeys]) {
      if (!members.has(key)) problems.push(`${at}: Rust has no ${key}`);
    }
    for (const [key, { type, required }] of members) {
      const value = object.keys.get(key);
      if (required && !value) problems.push(`${at}: missing ${key}`);
      const fields = structOf(type, structs);
      if (fields && object.spreadKeys.includes(key)) problems.push(`${at} ${key}: cannot read it in a spread`);
      if (!value) continue;
      if (value.kind === ts.SyntaxKind.NullKeyword) {
        if (!type.startsWith("Option<")) problems.push(`${at}: Rust takes no null for ${key}`);
      } else if (fields) problems.push(...compare(readObject(value, value.getSourceFile()), fields, `${at} ${key}`));
      else if (ts.isObjectLiteralExpression(value)) problems.push(`${at} ${key}: cannot read ${type}`);
    }
    return problems;
  }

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

  it("the arguments fit the parameters, and object arguments the fields of their struct", () => {
    const problems = calls.flatMap((call) => {
      const command = byName.get(call.name);
      return command ? compare(call, command.params, `${call.file}:${call.line} ${call.name}`) : [];
    });
    // The one gap: `writeUiSettings` (`state/ui-settings.ts`) gets its patch
    // as a parameter, so the call does not show its fields.
    expect(problems).toEqual([expect.stringMatching(/ ui_settings patch: cannot read patch$/)]);
  });

  // A cross-check of the parsing: required, optional and filled-in
  // parameters, a command with a further attribute, and both kinds of
  // spread.
  it("reads required, optional and filled-in parameters and spreads", () => {
    expect(Object.fromEntries(byName.get("create_session")!.params)).toEqual({
      hostId: { type: "String", required: true },
      cwd: { type: "String", required: true },
      name: { type: "Option<String>", required: false },
    });
    expect(byName.get("begin_connect")!.params.size).toBe(0);
    expect(byName.get("open_terminal")!.params.get("socket")?.required).toBe(false);
    const spread = (name: string) => calls.filter((call) => call.name === name).flatMap((call) => call.spreadKeys);
    expect(spread("list_sessions")).toContain("includeDefault");
    expect(spread("close_terminal")).toContain("socket");
  });

  // No struct among the arguments is renamed by serde today, hence a sample.
  it("reads the serde names of a struct and which fields may be missing", () => {
    const sample = (field: string): string => `struct Before {
    other: u8,
}

/// Not an attribute: \`#[serde(default)]\`.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub host_id: String,
    // Not a field: String,
    #[serde(rename = "sock")]
    pub tmux_socket: BTreeMap<String, u8>,
    pub key_path: Option<String>,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(deserialize_with = "lenient")]
    pub font_size: Option<u8>,
    ${field}
}
`;
    const required = (text: string, name: string) =>
      Object.fromEntries([...structFields(text, name)].map(([field, member]) => [field, member.required]));
    expect(required(sample(""), "Sample")).toEqual({ hostId: true, sock: true, keyPath: false, port: false, fontSize: true });
    expect(required('#[serde(default)]\nstruct Patch {\n    theme: String,\n}', "Patch")).toEqual({ theme: false });
    expect(() => structFields(sample("#[serde(flatten)]\n    rest: Rest,"), "Sample")).toThrow("cannot read #[serde(flatten)]");
    expect(() => structFields(sample(""), "Missing")).toThrow("cannot read struct Missing");
  });
});
