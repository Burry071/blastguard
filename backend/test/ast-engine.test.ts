import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { analyzeAst } from "../src/ast/index.js";
import { ALL_LINES, changedLines } from "../src/changed-lines.js";
import { compareFindings } from "../src/compare.js";
import { BlastRadiusSchema, CandidateFindingSchema, FindingSchema, type CandidateFinding } from "../src/contracts.js";
import { LIMITS } from "../src/limits.js";
import { applyGate } from "../src/pipeline/gate.js";
import type { ChangedFile, SourceFile } from "../src/snapshot.js";
import { lineStarts, lineText } from "../src/text.js";
import { loadScenario } from "./helpers/scenario.js";

const scenariosDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "ast", "shop-api", "scenarios");
const SCENARIOS = readdirSync(scenariosDir)
  .filter((name) => name.endsWith(".diff"))
  .map((name) => name.slice(0, -".diff".length))
  .sort();

function run(name: string) {
  const scenario = loadScenario("ast", "shop-api", name);
  return { scenario, result: analyzeAst({ files: scenario.headFiles, changes: scenario.changes }) };
}

/** `RULE SEVERITY file:line`, the part of a candidate a reviewer reads first. */
const brief = (candidates: readonly CandidateFinding[]): string[] =>
  candidates.map((c) => `${c.ruleId} ${c.severity} ${c.file}:${c.line}`);

describe("AST engine on real PR diffs", () => {
  describe("AST_IMPORT_OF_DELETED_MODULE", () => {
    it("flags every importer of a deleted module, including an extensionless import", () => {
      const { result } = run("delete-module");
      expect(brief(result.candidates)).toEqual([
        "AST_IMPORT_OF_DELETED_MODULE CRITICAL src/billing/invoice.ts:2",
        "AST_IMPORT_OF_DELETED_MODULE CRITICAL src/billing/refund.ts:2",
        "AST_IMPORT_OF_DELETED_MODULE CRITICAL src/reports/summary.ts:2",
      ]);
      const [first] = result.candidates;
      expect(first?.evidence).toBe('import { legacyFormat } from "../lib/legacy-format.js";');
      expect(first?.fix?.instruction).toContain("Restore src/lib/legacy-format.ts");
    });

    it("computes the blast radius from the importers of the deleted file", () => {
      const { result } = run("delete-module");
      expect(result.blastRadius).toEqual({
        changedFiles: [{ path: "src/lib/legacy-format.ts", status: "removed" }],
        totalChangedFiles: 1,
        impacted: [
          { file: "src/billing/invoice.ts", depth: 1, via: "src/lib/legacy-format.ts", line: 2 },
          { file: "src/billing/refund.ts", depth: 1, via: "src/lib/legacy-format.ts", line: 2 },
          { file: "src/reports/summary.ts", depth: 1, via: "src/lib/legacy-format.ts", line: 2 },
          { file: "src/api/invoice-route.ts", depth: 2, via: "src/billing/invoice.ts", line: 2 },
          { file: "src/api/report-route.ts", depth: 2, via: "src/reports/summary.ts", line: 2 },
          { file: "src/api/server.ts", depth: 3, via: "src/api/invoice-route.ts", line: 2 },
        ],
        totalImpacted: 6,
      });
    });

    it("tells the author where a renamed module went", () => {
      const { result } = run("rename-module-broken");
      expect(brief(result.candidates)).toEqual([
        "AST_IMPORT_OF_DELETED_MODULE CRITICAL src/billing/invoice.ts:2",
        "AST_IMPORT_OF_DELETED_MODULE CRITICAL src/billing/refund.ts:2",
        "AST_IMPORT_OF_DELETED_MODULE CRITICAL src/reports/summary.ts:2",
      ]);
      expect(result.candidates[0]?.fix?.instruction).toContain("src/lib/format-number.ts");
      expect(result.blastRadius.changedFiles).toEqual([{ path: "src/lib/format-number.ts", status: "renamed" }]);
    });

    it("is silent when the PR updates every importer of a renamed module", () => {
      const { result } = run("rename-module-fixed");
      expect(result.candidates).toEqual([]);
      expect(result.blastRadius).toEqual({
        changedFiles: [
          { path: "src/billing/invoice.ts", status: "modified" },
          { path: "src/billing/refund.ts", status: "modified" },
          { path: "src/lib/format-number.ts", status: "renamed" },
          { path: "src/reports/summary.ts", status: "modified" },
        ],
        totalChangedFiles: 4,
        impacted: [
          { file: "src/api/invoice-route.ts", depth: 1, via: "src/billing/invoice.ts", line: 2 },
          { file: "src/api/report-route.ts", depth: 1, via: "src/reports/summary.ts", line: 2 },
          { file: "src/api/server.ts", depth: 2, via: "src/api/invoice-route.ts", line: 2 },
          { file: "src/main.ts", depth: 3, via: "src/api/server.ts", line: 1 },
        ],
        totalImpacted: 4,
      });
    });

    it("is silent when nothing imports the deleted module", () => {
      const { result } = run("delete-unused-module");
      expect(result.candidates).toEqual([]);
      expect(result.blastRadius.totalImpacted).toBe(0);
      expect(result.blastRadius.changedFiles).toEqual([{ path: "src/lib/unused.ts", status: "removed" }]);
    });

    it("does not blame the PR for an import that never resolved (src/lib/ghost.js)", () => {
      for (const name of ["delete-module", "rename-module-broken"]) {
        expect(run(name).result.candidates.some((c) => c.file === "src/reports/archive.ts")).toBe(false);
      }
    });
  });

  describe("AST_MISSING_EXPORT", () => {
    it("flags every importer of a named export the PR removed", () => {
      const { result } = run("remove-export");
      expect(brief(result.candidates)).toEqual([
        "AST_MISSING_EXPORT CRITICAL src/inventory/valuation.ts:1",
        "AST_MISSING_EXPORT CRITICAL src/users/statement.ts:1",
      ]);
      const [first] = result.candidates;
      expect(first?.title).toBe('src/lib/money.ts does not export "parseMoney"');
      expect(first?.evidence).toBe('import { formatMoney, parseMoney } from "../lib/money.js";');
      expect(first?.fix?.instruction).toContain("ZERO, addMoney, formatMoney");
    });

    it("flags a default import when the PR turns the default export into a named export", () => {
      const { result } = run("drop-default-export");
      expect(brief(result.candidates)).toEqual([
        "AST_MISSING_EXPORT CRITICAL src/api/profile-route.ts:1",
        "AST_MISSING_EXPORT CRITICAL src/users/statement.ts:2",
      ]);
      expect(result.candidates[0]?.title).toBe("src/users/profile.ts does not export default export");
    });

    it("skips a module with `export *`, because a missing name is not provable", () => {
      // health-route imports { log } from "../lib", whose barrel now only has `export * from "./money.js"`.
      const { result } = run("barrel-drops-reexport");
      expect(result.candidates).toEqual([]);
      expect(result.blastRadius.impacted.map((i) => i.file)).toEqual(["src/api/health-route.ts", "src/api/server.ts", "src/main.ts"]);
    });

    it("ignores a broken import of a module the PR did not change", () => {
      // The new file imports roundMoney, which money.ts never exported. money.ts is not in the PR.
      expect(run("add-file-unknown-import").result.candidates).toEqual([]);
      // archive.ts imports countStockLegacy, which stock.ts never exported. stock.ts is not in the PR either.
      expect(run("remove-export").result.candidates.some((c) => c.file === "src/reports/archive.ts")).toBe(false);
    });
  });

  describe("AST_CALL_ARITY_MISMATCH", () => {
    it("flags calls that no longer match a signature the PR changed, including a namespace call", () => {
      const { result } = run("arity-add-required-param");
      expect(brief(result.candidates.filter((c) => c.ruleId === "AST_CALL_ARITY_MISMATCH"))).toEqual([
        "AST_CALL_ARITY_MISMATCH CRITICAL src/billing/invoice.ts:6",
        "AST_CALL_ARITY_MISMATCH CRITICAL src/billing/quote.ts:5",
        "AST_CALL_ARITY_MISMATCH CRITICAL src/orders/checkout.ts:10",
        "AST_CALL_ARITY_MISMATCH CRITICAL src/reports/archive.ts:6",
        "AST_CALL_ARITY_MISMATCH CRITICAL src/reports/summary.ts:6",
      ]);
      const namespaceCall = result.candidates.find((c) => c.file === "src/reports/summary.ts");
      expect(namespaceCall?.title).toBe("Call to tax.calculateTax passes 2 arguments");
      expect(namespaceCall?.evidence).toBe("const owed = tax.calculateTax(total.amount, region);");
      expect(namespaceCall?.fix?.instruction).toContain("now accepts 3 arguments, but this call passes 2");
    });

    it("skips a call with a spread argument, because its count is unknown", () => {
      const { result } = run("arity-add-required-param");
      expect(result.candidates.some((c) => c.file === "src/reports/daily.ts")).toBe(false);
    });

    it("catches an extra argument after the PR deletes a parameter line from a multi-line signature", () => {
      const { scenario, result } = run("arity-delete-param-line");
      expect(brief(result.candidates)).toEqual(["AST_CALL_ARITY_MISMATCH CRITICAL src/orders/cart.ts:6"]);
      expect(result.candidates[0]?.fix?.instruction).toContain("now accepts 1 arguments, but this call passes 2");
      // The only change to tax.ts is a deletion: there is no added head line inside the signature.
      const tax = scenario.changes.find((c) => c.path === "src/billing/tax.ts");
      expect(tax?.changed.kind === "lines" && tax.changed.added.size).toBe(0);
    });

    it("matches a default import to the default export's signature", () => {
      const { result } = run("arity-default-export");
      expect(brief(result.candidates)).toEqual([
        "AST_CALL_ARITY_MISMATCH CRITICAL src/api/profile-route.ts:4",
        "AST_CALL_ARITY_MISMATCH CRITICAL src/users/statement.ts:5",
      ]);
      expect(result.candidates[0]?.fix?.instruction).toContain("The default export in src/users/profile.ts now accepts 2 arguments");
    });

    it("accepts a new optional parameter: existing calls still match", () => {
      const { result } = run("arity-optional-param");
      expect(result.candidates.filter((c) => c.ruleId === "AST_CALL_ARITY_MISMATCH")).toEqual([]);
    });

    it("ignores a wrong call when the PR did not touch the signature", () => {
      // archive.ts calls calculateTax(5), which never matched. Both PRs edit tax.ts, but not the signature.
      for (const name of ["tax-rates-only", "tax-body-only"]) {
        expect(run(name).result.candidates.filter((c) => c.ruleId === "AST_CALL_ARITY_MISMATCH")).toEqual([]);
      }
    });
  });

  describe("AST_WIDE_BLAST_RADIUS", () => {
    it("is HIGH for a changed export with 10 or more direct importers", () => {
      const { result } = run("wide-high-body");
      expect(brief(result.candidates)).toEqual(["AST_WIDE_BLAST_RADIUS HIGH src/lib/money.ts:7"]);
      const [finding] = result.candidates;
      expect(finding?.title).toBe("formatMoney in src/lib/money.ts is imported by 12 files");
      expect(finding?.evidence).toBe("export function formatMoney(value: Money): string {");
      expect(finding?.fix?.instruction).toBe(
        "Review and test the 12 direct importers of formatMoney before merging: " +
          "src/api/invoice-route.ts, src/api/orders-route.ts, src/api/report-route.ts, src/billing/invoice.ts, " +
          "src/billing/quote.ts, and 7 more.",
      );
    });

    it("is MEDIUM for 3 to 9 importers, which the gate then drops", () => {
      const { result } = run("tax-body-only");
      expect(brief(result.candidates)).toEqual(["AST_WIDE_BLAST_RADIUS MEDIUM src/billing/tax.ts:3"]);
      expect(applyGate(result.candidates)).toMatchObject({ findings: [], noiseFiltered: 1 });
    });

    it("still reports a compatible signature change as a blast radius risk", () => {
      expect(brief(run("arity-optional-param").result.candidates)).toEqual(["AST_WIDE_BLAST_RADIUS HIGH src/lib/money.ts:7"]);
    });

    it("is silent when the changed line is not inside an exported declaration", () => {
      const { result } = run("tax-rates-only");
      expect(result.candidates).toEqual([]);
      expect(result.blastRadius.totalImpacted).toBe(11); // 7 at depth 1, 3 at depth 2, server.ts at depth 3
    });

    it("is silent below 3 importers", () => {
      expect(run("arity-default-export").result.candidates.every((c) => c.ruleId !== "AST_WIDE_BLAST_RADIUS")).toBe(true);
    });

    it("does not count a deletion next to a declaration as a change to it", () => {
      // parseMoney (and its TODO comment) were deleted right after addMoney and before ZERO.
      expect(run("remove-export").result.candidates.every((c) => c.ruleId !== "AST_WIDE_BLAST_RADIUS")).toBe(true);
    });
  });

  describe("every scenario", () => {
    it.each(SCENARIOS)("%s: findings are valid, unique, sorted, and quote the line they cite", (name) => {
      const { scenario, result } = run(name);
      const ids = new Set<string>();
      for (const c of result.candidates) {
        expect(CandidateFindingSchema.safeParse(c).success).toBe(true);
        expect(ids.has(c.id)).toBe(false);
        ids.add(c.id);
        expect(c.category).toBe("blast-radius");
        expect(c.fix?.source).toBe("rule");

        const text = scenario.headText.get(c.file);
        expect(text, `${c.file} must exist at head`).toBeDefined();
        const cited = lineText(text ?? "", lineStarts(text ?? ""), c.line);
        expect(cited?.trim().startsWith(c.evidence ?? "\0"), `${c.ruleId} at ${c.file}:${c.line}`).toBe(true);
      }
      const gated = applyGate(result.candidates);
      for (const f of gated.findings) expect(FindingSchema.safeParse(f).success).toBe(true);
      for (let i = 1; i < result.candidates.length; i++) {
        expect(compareFindings(result.candidates[i - 1]!, result.candidates[i]!)).toBeLessThan(0);
      }
      expect(result.blastRadius.impacted.length).toBeLessThanOrEqual(LIMITS.maxImpactedFilesListed);
    });

    it("covers every rule with at least one positive scenario", () => {
      const seen = new Set<string>();
      for (const name of SCENARIOS) for (const c of run(name).result.candidates) seen.add(c.ruleId);
      expect([...seen].sort()).toEqual([
        "AST_CALL_ARITY_MISMATCH",
        "AST_IMPORT_OF_DELETED_MODULE",
        "AST_MISSING_EXPORT",
        "AST_WIDE_BLAST_RADIUS",
      ]);
    });
  });
});

describe("Property 1: determinism under file-order shuffles", () => {
  const scenarioArb = fc.constantFrom(...SCENARIOS);

  it("returns deep-equal output for any order of files and changes", () => {
    fc.assert(
      fc.property(scenarioArb, fc.nat(), fc.nat(), (name, seedA, seedB) => {
        const scenario = loadScenario("ast", "shop-api", name);
        const rotate = <T>(items: readonly T[], seed: number): T[] => {
          if (items.length === 0) return [];
          const k = seed % items.length;
          return [...items.slice(k), ...items.slice(0, k)];
        };
        const baseline = analyzeAst({ files: scenario.headFiles, changes: scenario.changes });
        const shuffled = analyzeAst({
          files: rotate([...scenario.headFiles].reverse(), seedA),
          changes: rotate([...scenario.changes].reverse(), seedB),
        });
        expect(shuffled).toEqual(baseline);
        expect(JSON.stringify(shuffled)).toBe(JSON.stringify(baseline));
      }),
      { numRuns: 60 },
    );
  });

  it("returns the same output when run twice on the same input", () => {
    for (const name of SCENARIOS) {
      const { scenario } = run(name);
      const input = { files: scenario.headFiles, changes: scenario.changes };
      expect(JSON.stringify(analyzeAst(input))).toBe(JSON.stringify(analyzeAst(input)));
    }
  });
});

describe("Property 5: blast radius depth and uniqueness", () => {
  interface Graph {
    readonly count: number;
    /** edges[i] = indexes file i imports. */
    readonly edges: readonly (readonly number[])[];
    readonly changed: readonly number[];
  }

  const graphArb: fc.Arbitrary<Graph> = fc.integer({ min: 2, max: 14 }).chain((count) =>
    fc.record({
      count: fc.constant(count),
      edges: fc.array(fc.uniqueArray(fc.integer({ min: 0, max: count - 1 }), { maxLength: 4 }), { minLength: count, maxLength: count }),
      changed: fc.uniqueArray(fc.integer({ min: 0, max: count - 1 }), { minLength: 1, maxLength: 3 }),
    }),
  );

  const nameOf = (i: number): string => `src/f${String(i).padStart(2, "0")}.ts`;

  function build(graph: Graph): { files: SourceFile[]; changes: ChangedFile[] } {
    const files = Array.from({ length: graph.count }, (_, i): SourceFile => {
      const imports = (graph.edges[i] ?? []).filter((t) => t !== i).map((t) => `import { value as v${t} } from "./f${String(t).padStart(2, "0")}.js";`);
      return { path: nameOf(i), text: `${imports.join("\n")}\nexport const value = ${i};\n` };
    });
    const changes = graph.changed.map((i): ChangedFile => ({ path: nameOf(i), status: "modified", changed: ALL_LINES }));
    return { files, changes };
  }

  /** Independent oracle: plain BFS over reverse edges, written without reusing the engine. */
  function oracle(graph: Graph): Map<string, number> {
    const importers = new Map<number, number[]>();
    graph.edges.forEach((targets, from) => {
      for (const to of targets) if (to !== from) importers.set(to, [...(importers.get(to) ?? []), from]);
    });
    const depth = new Map<number, number>(graph.changed.map((i) => [i, 0]));
    let frontier = [...graph.changed];
    for (let d = 1; d <= LIMITS.maxBlastRadiusDepth; d++) {
      const next: number[] = [];
      for (const node of frontier) {
        for (const importer of importers.get(node) ?? []) {
          if (!depth.has(importer)) {
            depth.set(importer, d);
            next.push(importer);
          }
        }
      }
      frontier = next;
    }
    return new Map([...depth].filter(([, d]) => d > 0).map(([i, d]) => [nameOf(i), d]));
  }

  it("lists each impacted file once, at its shortest reverse-import distance, within depth 3", () => {
    fc.assert(
      fc.property(graphArb, (graph) => {
        const { files, changes } = build(graph);
        const { blastRadius } = analyzeAst({ files, changes });
        const expected = oracle(graph);

        const listed = blastRadius.impacted.map((i) => i.file);
        expect(new Set(listed).size).toBe(listed.length);
        expect(blastRadius.totalImpacted).toBe(expected.size);
        expect(new Map(blastRadius.impacted.map((i) => [i.file, i.depth]))).toEqual(expected);

        const changedNames = new Set(graph.changed.map(nameOf));
        for (const item of blastRadius.impacted) {
          expect(item.depth).toBeGreaterThanOrEqual(1);
          expect(item.depth).toBeLessThanOrEqual(LIMITS.maxBlastRadiusDepth);
          expect(changedNames.has(item.file)).toBe(false);
          // `via` is something the file imports, one step closer to a changed file.
          const index = Number(item.file.slice("src/f".length, -".ts".length));
          const viaIndex = Number(item.via.slice("src/f".length, -".ts".length));
          expect(graph.edges[index]).toContain(viaIndex);
          const viaDepth = changedNames.has(item.via) ? 0 : expected.get(item.via);
          expect(viaDepth).toBe(item.depth - 1);
          // `line` is the line of the file that imports `via`: the first such import, in source order.
          const text = files.find((f) => f.path === item.file)?.text ?? "";
          const viaSpecifier = `./f${String(viaIndex).padStart(2, "0")}.js`;
          const lines = text.split("\n");
          expect(lines[(item.line ?? 0) - 1], `${item.file}:${item.line}`).toContain(`"${viaSpecifier}"`);
          expect(lines.findIndex((l) => l.includes(`"${viaSpecifier}"`)) + 1).toBe(item.line);
        }
        // Sorted by depth, then path.
        const keys = blastRadius.impacted.map((i) => `${i.depth}|${i.file}`);
        expect(keys).toEqual([...keys].sort());
      }),
      { numRuns: 200 },
    );
  });

  it("lists at most 200 impacted files but reports the true total", () => {
    const hub = { path: "src/hub.ts", text: "export const hub = 1;\n" };
    const importers = Array.from({ length: 250 }, (_, i): SourceFile => ({
      path: `src/users/u${String(i).padStart(3, "0")}.ts`,
      text: 'import { hub } from "../hub.js";\nexport const use = hub;\n',
    }));
    const { blastRadius } = analyzeAst({
      files: [hub, ...importers],
      changes: [{ path: "src/hub.ts", status: "modified", changed: ALL_LINES }],
    });
    expect(blastRadius.impacted).toHaveLength(LIMITS.maxImpactedFilesListed);
    expect(blastRadius.totalImpacted).toBe(250);
    expect(blastRadius.impacted[0]?.file).toBe("src/users/u000.ts");
  });
});

describe("analyzeAst edge cases", () => {
  const change = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({
    path,
    status: "modified",
    changed: ALL_LINES,
    ...extra,
  });

  it("ignores files that are not TypeScript sources, including declaration files", () => {
    const { blastRadius, candidates } = analyzeAst({
      files: [
        { path: "src/a.ts", text: "export const a = 1;\n" },
        { path: "src/a.d.ts", text: "export declare const a: number;\n" },
        { path: "main.tf", text: 'resource "aws_instance" "x" {}\n' },
      ],
      changes: [change("src/a.ts"), change("src/a.d.ts"), change("main.tf"), change("README.md")],
    });
    expect(blastRadius.changedFiles).toEqual([{ path: "src/a.ts", status: "modified" }]);
    expect(candidates).toEqual([]);
  });

  it("lists a changed file that the archive limits dropped, without analyzing it", () => {
    const { blastRadius } = analyzeAst({
      files: [{ path: "src/b.ts", text: 'import { a } from "./a.js";\n' }],
      changes: [change("src/a.ts")],
    });
    expect(blastRadius.changedFiles).toEqual([{ path: "src/a.ts", status: "modified" }]);
    expect(blastRadius.totalImpacted).toBe(0);
  });

  it("does not attribute a call to an import that a local declaration shadows", () => {
    const { candidates } = analyzeAst({
      files: [
        { path: "src/lib.ts", text: "export function f(a: number, b: number) {}\n" },
        {
          path: "src/use.ts",
          text: 'import { f } from "./lib.js";\nexport function run(f: (x: number) => void) {\n  f(1);\n}\n',
        },
      ],
      changes: [change("src/lib.ts")],
    });
    expect(candidates.filter((c) => c.ruleId === "AST_CALL_ARITY_MISMATCH")).toEqual([]);
  });

  it("skips arity for overloaded functions and for importers with syntax errors", () => {
    const { candidates } = analyzeAst({
      files: [
        { path: "src/lib.ts", text: "export function f(a: number): void;\nexport function f(a: number, b: number): void;\nexport function f() {}\n" },
        { path: "src/use.ts", text: 'import { f } from "./lib.js";\nf(1, 2, 3);\n' },
        { path: "src/lib2.ts", text: "export function g(a: number, b: number) {}\n" },
        { path: "src/broken.ts", text: 'import { g } from "./lib2.js";\ng(1;\n' },
      ],
      changes: [change("src/lib.ts"), change("src/lib2.ts")],
    });
    expect(candidates.filter((c) => c.ruleId === "AST_CALL_ARITY_MISMATCH")).toEqual([]);
  });

  it("flags too many arguments as well as too few, and reads a rest parameter as unbounded", () => {
    const { candidates } = analyzeAst({
      files: [
        { path: "src/lib.ts", text: "export function two(a: number, b: number) {}\nexport function many(a: number, ...r: number[]) {}\n" },
        { path: "src/use.ts", text: 'import { two, many } from "./lib.js";\ntwo(1, 2, 3);\nmany();\nmany(1, 2, 3, 4);\ntwo(1, 2);\n' },
      ],
      changes: [change("src/lib.ts")],
    });
    expect(brief(candidates.filter((c) => c.ruleId === "AST_CALL_ARITY_MISMATCH"))).toEqual([
      "AST_CALL_ARITY_MISMATCH CRITICAL src/use.ts:2",
      "AST_CALL_ARITY_MISMATCH CRITICAL src/use.ts:3",
    ]);
  });

  it("flags a re-export of a name the changed module lacks, but not a type-only namespace import", () => {
    const { candidates } = analyzeAst({
      files: [
        { path: "src/lib.ts", text: "export const present = 1;\n" },
        { path: "src/barrel.ts", text: 'export { present, absent } from "./lib.js";\n' },
        { path: "src/ns.ts", text: 'import * as lib from "./lib.js";\nexport const x = lib.anything;\n' },
      ],
      changes: [change("src/lib.ts")],
    });
    expect(brief(candidates.filter((c) => c.ruleId === "AST_MISSING_EXPORT"))).toEqual(["AST_MISSING_EXPORT CRITICAL src/barrel.ts:1"]);
  });

  it("treats a deletion-only change to a signature as a change", () => {
    const files = [
      { path: "src/lib.ts", text: "export function f(\n  a: number,\n): void {}\n" },
      { path: "src/use.ts", text: 'import { f } from "./lib.js";\nf(1, 2);\n' },
    ];
    const inside = analyzeAst({ files, changes: [change("src/lib.ts", { changed: changedLines([], [2]) })] });
    expect(inside.candidates.map((c) => c.ruleId)).toEqual(["AST_CALL_ARITY_MISMATCH"]);
    const before = analyzeAst({ files, changes: [change("src/lib.ts", { changed: changedLines([], [0]) })] });
    expect(before.candidates).toEqual([]);
  });

  it("treats a TypeScript file renamed to a non-TypeScript path as deleted", () => {
    const { candidates, blastRadius } = analyzeAst({
      files: [
        { path: "src/use.ts", text: 'import { a } from "./data.js";\n' },
        { path: "src/data.json", text: "{}" },
      ],
      changes: [{ path: "src/data.json", previousPath: "src/data.ts", status: "renamed", changed: ALL_LINES }],
    });
    expect(brief(candidates)).toEqual(["AST_IMPORT_OF_DELETED_MODULE CRITICAL src/use.ts:1"]);
    expect(blastRadius.changedFiles).toEqual([{ path: "src/data.ts", status: "removed" }]);
  });

  it("does not call a module deleted when another head file still satisfies the import", () => {
    // The PR replaced src/a.ts with src/a/index.ts. An extensionless `./a` resolves to the new file;
    // `./a.js` cannot (a directory index only applies to extensionless specifiers), so it is broken.
    const { candidates } = analyzeAst({
      files: [
        { path: "src/a/index.ts", text: "export const a = 1;\n" },
        { path: "src/bundler.ts", text: 'import { a } from "./a";\n' },
        { path: "src/nodenext.ts", text: 'import { a } from "./a.js";\n' },
      ],
      changes: [
        { path: "src/a.ts", status: "removed", changed: ALL_LINES },
        { path: "src/a/index.ts", status: "added", changed: ALL_LINES },
      ],
    });
    expect(brief(candidates)).toEqual(["AST_IMPORT_OF_DELETED_MODULE CRITICAL src/nodenext.ts:1"]);
  });

  it("lists at most 500 changed files, sorted by path, but reports the true total", () => {
    const paths = Array.from({ length: 700 }, (_, i) => `src/m${String(i).padStart(3, "0")}.ts`);
    const { blastRadius } = analyzeAst({
      files: paths.map((path) => ({ path, text: "export const v = 1;\n" })),
      changes: [...paths].reverse().map((path) => change(path)),
    });
    expect(blastRadius.changedFiles).toHaveLength(LIMITS.maxChangedFilesListed);
    expect(blastRadius.changedFiles[0]?.path).toBe("src/m000.ts");
    expect(blastRadius.changedFiles[499]?.path).toBe("src/m499.ts");
    expect(blastRadius.totalChangedFiles).toBe(700);
    expect(BlastRadiusSchema.safeParse(blastRadius).success).toBe(true);
  });

  it("returns an empty analysis for an empty snapshot", () => {
    expect(analyzeAst({ files: [], changes: [] })).toEqual({
      blastRadius: { changedFiles: [], totalChangedFiles: 0, impacted: [], totalImpacted: 0 },
      candidates: [],
    });
  });
});
