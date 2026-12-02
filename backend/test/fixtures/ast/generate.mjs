// Regenerates backend/test/fixtures/ast/shop-api/scenarios/*.diff from shop-api/tree.
// Run from anywhere:  node backend/test/fixtures/ast/generate.mjs
// See ../generate-lib.mjs for how a scenario becomes a real `git diff`.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, move, remove, replace, write } from "../generate-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCENARIOS = {
  // AST_IMPORT_OF_DELETED_MODULE
  "delete-module": [remove("src/lib/legacy-format.ts")],
  "rename-module-broken": [move("src/lib/legacy-format.ts", "src/lib/format-number.ts")],
  "rename-module-fixed": [
    move("src/lib/legacy-format.ts", "src/lib/format-number.ts"),
    replace("src/billing/invoice.ts", "../lib/legacy-format.js", "../lib/format-number.js"),
    replace("src/billing/refund.ts", "../lib/legacy-format.js", "../lib/format-number.js"),
    replace("src/reports/summary.ts", "../lib/legacy-format", "../lib/format-number.js"),
  ],
  "delete-unused-module": [remove("src/lib/unused.ts")],

  // AST_MISSING_EXPORT
  "remove-export": [
    replace(
      "src/lib/money.ts",
      '// TODO(shop): support rounding modes\nexport function parseMoney(text: string): Money {\n  const [currency = "USD", amount = "0"] = text.split(" ");\n  return { amount: Number(amount), currency };\n}\n\n',
      "",
    ),
  ],
  "drop-default-export": [
    replace("src/users/profile.ts", "export default function displayName", "export function displayName"),
  ],
  "barrel-drops-reexport": [replace("src/lib/index.ts", 'export * from "./logger.js";\n', "")],
  "add-file-unknown-import": [
    write(
      "src/reports/weekly.ts",
      'import { formatMoney, roundMoney, type Money } from "../lib/money.js";\n\nexport function weekly(totals: Money[]): string {\n  return totals.map((t) => formatMoney(roundMoney(t))).join(", ");\n}\n',
    ),
  ],

  // AST_CALL_ARITY_MISMATCH
  "arity-add-required-param": [
    replace(
      "src/billing/tax.ts",
      "export function calculateTax(amount: number, region: string): number {",
      "export function calculateTax(amount: number, region: string, currency: string): number {",
    ),
  ],
  "arity-delete-param-line": [replace("src/billing/tax.ts", "  percent: number,\n", "")],
  "arity-optional-param": [
    replace(
      "src/lib/money.ts",
      "export function formatMoney(value: Money): string {",
      "export function formatMoney(value: Money, locale?: string): string {",
    ),
  ],
  "arity-default-export": [
    replace(
      "src/users/profile.ts",
      "export default function displayName(user: User): string {",
      "export default function displayName(user: User, locale: string): string {",
    ),
  ],

  // Changes that touch lines the rules must not react to, and AST_WIDE_BLAST_RADIUS
  "tax-rates-only": [
    replace(
      "src/billing/tax.ts",
      "const RATES: Record<string, number> = { US: 0.07, DE: 0.19, GB: 0.2 };",
      "const RATES: Record<string, number> = { US: 0.08, DE: 0.19, GB: 0.2 };",
    ),
  ],
  "tax-body-only": [
    replace(
      "src/billing/tax.ts",
      "  return Math.round(amount * rate * 100) / 100;\n}\n\nexport function taxRegions",
      "  return Math.round((amount * rate + Number.EPSILON) * 100) / 100;\n}\n\nexport function taxRegions",
    ),
  ],
  "wide-high-body": [
    replace(
      "src/lib/money.ts",
      "  return `${value.currency} ${value.amount.toFixed(2)}`;",
      '  return `${value.currency} ${value.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })}`;',
    ),
  ],
};

generate({
  tree: join(here, "shop-api", "tree"),
  out: join(here, "shop-api", "scenarios"),
  scenarios: SCENARIOS,
});
