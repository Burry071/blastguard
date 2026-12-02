import { describe, expect, it } from "vitest";
import { indexImports, parseModule } from "../src/ast/parse.js";
import { isTypeScriptSource, resolveRelative } from "../src/ast/resolve.js";
import { lineNumberAt, lineStarts } from "../src/text.js";

const parse = (source: string) => parseModule("src/m.ts", source);
const sig = (source: string, name: string) => parse(source).exports.get(name)?.signature;

describe("indexImports", () => {
  it("lists every static form with the line of its specifier", () => {
    const text = [
      'import a from "./a";', //                   1
      'import type { T } from "./b";', //          2
      'import "./side-effect";', //                3
      'export * from "./c";', //                    4
      'export { x } from "./d";', //                5
      'import e = require("./e");', //              6
      "const lazy = () => import(", //              7
      '  "./f",', //                                8
      ");", //                                      9
      'const r = require("./not-detected");', //   10
      "import { y } from 'pkg';", //               11
    ].join("\n");
    expect(indexImports(text)).toEqual([
      { specifier: "./a", line: 1 },
      { specifier: "./b", line: 2 },
      { specifier: "./side-effect", line: 3 },
      { specifier: "./c", line: 4 },
      { specifier: "./d", line: 5 },
      { specifier: "./e", line: 6 },
      { specifier: "./f", line: 8 },
      { specifier: "pkg", line: 11 },
    ]);
  });

  it("counts lines by \\n only, so a lone \\r or U+2028 never shifts a line number", () => {
    const text = 'const a = 1;\rconst b = 2;\u2028\nimport x from "./x";\r\nimport y from "./y";\n';
    expect(indexImports(text)).toEqual([
      { specifier: "./x", line: 2 },
      { specifier: "./y", line: 3 },
    ]);
    const starts = lineStarts("a\nbb\n\nccc");
    expect([0, 1, 2, 4, 5, 6].map((pos) => lineNumberAt(starts, pos))).toEqual([1, 1, 2, 2, 3, 4]);
  });
});

describe("parseModule: exports", () => {
  it("collects every declaration form and records declaration line ranges", () => {
    const source = [
      "export interface A { x: number }", //             1
      "export type B = string;", //                       2
      "export enum C { One }", //                         3
      "export class D {", //                              4
      "  m() {}", //                                      5
      "}", //                                             6
      "export namespace E { export const q = 1 }", //     7
      "export const f = 1, g = 2;", //                    8
      "export const { h, i: j } = { h: 1, i: 2 };", //    9
      "const local = 1;", //                             10
      "export { local as renamed };", //                 11
      'export { remote } from "./r";', //                12
      'export * as ns from "./s";', //                   13
      "export default class {}", //                      14
    ].join("\n");
    const result = parse(source);
    expect([...result.exports.keys()].sort()).toEqual(
      ["A", "B", "C", "D", "E", "default", "f", "g", "h", "j", "ns", "remote", "renamed"].sort(),
    );
    expect(result.exports.get("D")).toMatchObject({ startLine: 4, endLine: 6 });
    expect(result.exports.get("renamed")).toMatchObject({ startLine: 10, endLine: 10 });
    expect(result.exports.get("default")).toMatchObject({ startLine: 14, endLine: 14 });
    expect(result.openExports).toBe(false);
  });

  it("marks the export list open for `export *`, `export =`, and syntax errors", () => {
    expect(parse('export * from "./x"; export const a = 1;').openExports).toBe(true);
    expect(parse("const a = 1; export = a;").openExports).toBe(true);
    const broken = parse("export function f( {");
    expect(broken.hasSyntaxErrors).toBe(true);
    expect(broken.openExports).toBe(true);
    expect(parse("export const ok = 1;").hasSyntaxErrors).toBe(false);
  });

  it("does not treat `export * as ns` as an open export list", () => {
    const result = parse('export * as ns from "./x"; export const a = 1;');
    expect(result.openExports).toBe(false);
    expect(result.exports.has("ns")).toBe(true);
  });
});

describe("parseModule: function arity", () => {
  it.each([
    ["required parameters", "export function f(a: number, b: string) {}", { min: 2, max: 2 }],
    ["an optional parameter", "export function f(a: number, b?: string) {}", { min: 1, max: 2 }],
    ["a default value", "export function f(a: number, b = 1) {}", { min: 1, max: 2 }],
    ["a rest parameter", "export function f(a: number, ...rest: string[]) {}", { min: 1, max: Infinity }],
    ["no parameters", "export function f() {}", { min: 0, max: 0 }],
    ["a this parameter, which is not an argument", "export function f(this: Window, a: number) {}", { min: 1, max: 1 }],
    ["a trailing void parameter, which a caller may omit", "export function f(a: number, b: void) {}", { min: 1, max: 2 }],
    ["a trailing T parameter where T may be void", "export function f<T>(a: number, b: T) {}", { min: 1, max: 2 }],
    ["a required parameter after a default", "export function f(a = 1, b: string) {}", { min: 2, max: 2 }],
    ["an arrow function constant", "export const f = (a: number, b: number) => a + b;", { min: 2, max: 2 }],
    ["a parenthesized function expression", "export const f = (function (a: number) {});", { min: 1, max: 1 }],
    ["a default export function", "export default function (a: number) {}", { min: 1, max: 1 }],
    ["a default export arrow", "export default (a: number, b: number) => a;", { min: 2, max: 2 }],
  ])("reads %s", (_name, source, expected) => {
    const name = source.includes("export default") ? "default" : "f";
    expect(sig(source, name)).toMatchObject(expected);
  });

  it.each([
    ["overloaded functions", "export function f(a: number): void;\nexport function f(a: number, b: number): void;\nexport function f(a: number, b?: number) {}"],
    ["a bodiless declaration", "export declare function f(a: number): void;"],
    ["a let binding that may be reassigned", "export let f = (a: number) => a;"],
    ["a function wrapped in a call", "export const f = memoize((a: number) => a);"],
    ["a function with an explicit type annotation", "export const f: (a: number, b: number) => number = (a) => a;"],
    ["a class", "export class f { constructor(a: number) {} }"],
  ])("gives no signature for %s", (_name, source) => {
    expect(sig(source, "f")).toBeUndefined();
  });

  it("follows `export { local as alias }` and `export default identifier` to the local function", () => {
    const source = "function fn(a: number, b: number) {}\nexport { fn as alias };\nexport default fn;";
    expect(sig(source, "alias")).toMatchObject({ min: 2, max: 2 });
    expect(sig(source, "default")).toMatchObject({ min: 2, max: 2 });
  });

  it("spans the signature from the declaration to the closing parenthesis, not the body", () => {
    const source = ["export function f(", "  a: number,", "  b: number,", "): number {", "  return a + b;", "}"].join("\n");
    expect(sig(source, "f")).toMatchObject({ startLine: 1, endLine: 4 });
    expect(parse(source).exports.get("f")).toMatchObject({ startLine: 1, endLine: 6 });
  });
});

describe("parseModule: imports and calls", () => {
  const source = [
    'import def, { a, b as bee, type T } from "./m.js";', //   1
    'import * as ns from "./n.js";', //                         2
    'import "./side.js";', //                                   3
    'export { c as see } from "./c.js";', //                    4
    "", //                                                      5
    "def(1);", //                                               6
    "bee(1, 2);", //                                            7
    "ns.member(1, ...rest);", //                                8
    "ns.deep.member(1);", //                                    9
    "obj.a(1);", //                                            10
    "a?.(1);", //                                              11
    "a(...args, 1);", //                                       12
  ].join("\n");

  it("records bindings with the imported name, the local name, and their kind", () => {
    const { imports } = parse(source);
    expect(imports.map((i) => [i.specifier, i.form, i.line])).toEqual([
      ["./m.js", "import", 1],
      ["./n.js", "import", 2],
      ["./side.js", "import", 3],
      ["./c.js", "reexport", 4],
    ]);
    expect(imports[0]?.bindings.map((b) => [b.local, b.imported, b.kind])).toEqual([
      ["def", "default", "default"],
      ["a", "a", "named"],
      ["bee", "b", "named"],
      ["T", "T", "named"],
    ]);
    expect(imports[1]?.bindings.map((b) => [b.local, b.imported, b.kind])).toEqual([["ns", "*", "namespace"]]);
    expect(imports[3]?.bindings.map((b) => [b.local, b.imported])).toEqual([["see", "c"]]);
  });

  it("records only calls rooted at an import binding, with argument count and spread", () => {
    expect(parse(source).calls).toEqual([
      { callee: "def", line: 6, argCount: 1, hasSpread: false },
      { callee: "bee", line: 7, argCount: 2, hasSpread: false },
      { callee: "ns.member", line: 8, argCount: 2, hasSpread: true },
      { callee: "a", line: 11, argCount: 1, hasSpread: false },
      { callee: "a", line: 12, argCount: 2, hasSpread: true },
    ]);
  });

  it("lists names declared besides imports so a shadowed binding is never blamed", () => {
    const shadow = parse(
      [
        'import { f, g, h, k } from "./m.js";',
        "export function run(g: number) {",
        "  const { h } = { h: 1 };",
        "  f(1);",
        "}",
        "class k {}",
      ].join("\n"),
    );
    expect([...shadow.shadowed].sort()).toEqual(["g", "h", "k", "run"]);
  });
});

describe("resolveRelative", () => {
  const files = new Set([
    "src/a.ts",
    "src/b.tsx",
    "src/dir/index.ts",
    "src/dir2/index.tsx",
    "src/c.mts",
    "src/d.cts",
    "src/e.ts",
    "src/e.tsx",
    "src/f.ts",
    "src/f/index.ts",
    "index.ts",
  ]);
  const exists = (p: string) => files.has(p);
  const resolve = (spec: string, from = "src/x/y.ts") => resolveRelative(from, spec, exists);

  it("follows the fixed probe order", () => {
    expect(resolve("../a")).toBe("src/a.ts");
    expect(resolve("../a.js")).toBe("src/a.ts");
    expect(resolve("../a.ts")).toBe("src/a.ts");
    expect(resolve("../b.js")).toBe("src/b.tsx");
    expect(resolve("../b.jsx")).toBe("src/b.tsx");
    expect(resolve("../c.mjs")).toBe("src/c.mts");
    expect(resolve("../d.cjs")).toBe("src/d.cts");
    expect(resolve("../dir")).toBe("src/dir/index.ts");
    expect(resolve("../dir/")).toBe("src/dir/index.ts");
    expect(resolve("../dir2")).toBe("src/dir2/index.tsx");
  });

  it("prefers the file over the directory and .ts over .tsx", () => {
    expect(resolve("../f")).toBe("src/f.ts");
    expect(resolve("../e")).toBe("src/e.ts");
    expect(resolve("../e.js")).toBe("src/e.ts");
  });

  it("resolves from the repository root and from `.`", () => {
    expect(resolve("./a", "src/z.ts")).toBe("src/a.ts");
    expect(resolve("../index", "src/z.ts")).toBe("index.ts");
    expect(resolve(".", "src/dir/z.ts")).toBe("src/dir/index.ts");
    expect(resolve("..", "src/dir/z.ts")).toBeUndefined(); // src/index.* does not exist
  });

  it("ignores bare packages, absolute paths, and anything that leaves the repository", () => {
    expect(resolve("react")).toBeUndefined();
    expect(resolve("@scope/pkg")).toBeUndefined();
    expect(resolve("/etc/passwd")).toBeUndefined();
    expect(resolve("../../../../a")).toBeUndefined();
    expect(resolve("../nope")).toBeUndefined();
  });

  it("recognizes TypeScript sources but not declaration files", () => {
    for (const p of ["a.ts", "a.tsx", "a.mts", "a.cts", "src/deep/a.ts"]) expect(isTypeScriptSource(p)).toBe(true);
    for (const p of ["a.d.ts", "a.d.mts", "a.d.cts", "a.js", "a.tf", "a.json", "ts"]) expect(isTypeScriptSource(p)).toBe(false);
  });
});
