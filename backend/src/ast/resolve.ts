/**
 * Relative import resolution against a fixed set of repository paths. Pure: it only asks the
 * caller's `exists` function, never the file system.
 */
import { posix } from "node:path";

/** `.js` and friends resolve to their TypeScript sources, in this order (how `nodenext` resolves them). */
const EXTENSION_SWAPS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

const TYPESCRIPT_SOURCE = /\.(?:ts|tsx|mts|cts)$/;
const DECLARATION_FILE = /\.d\.(?:ts|mts|cts)$/;

/** A TypeScript source the AST engine analyzes: `.ts`, `.tsx`, `.mts`, `.cts`, but never `.d.ts`. */
export function isTypeScriptSource(path: string): boolean {
  return TYPESCRIPT_SOURCE.test(path) && !DECLARATION_FILE.test(path);
}

export function isRelativeSpecifier(specifier: string): boolean {
  return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
}

/**
 * Probe order: exact path; `.js/.jsx/.mjs/.cjs` swapped to `.ts/.tsx/.mts/.cts`; then `.ts`, `.tsx`,
 * `/index.ts`, `/index.tsx`. Bare package specifiers and paths that leave the repository return
 * `undefined`.
 */
export function resolveRelative(
  fromPath: string,
  specifier: string,
  exists: (path: string) => boolean,
): string | undefined {
  if (!isRelativeSpecifier(specifier)) return undefined;

  const joined = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
  if (joined === ".." || joined.startsWith("../")) return undefined;
  const base = joined === "." ? "" : joined.replace(/\/+$/, "");
  const directory = base === "" ? "" : `${base}/`;

  const probes: string[] = [];
  if (base !== "") {
    probes.push(base);
    const extension = /\.[cm]?jsx?$/.exec(base)?.[0];
    const swaps = extension === undefined ? undefined : EXTENSION_SWAPS[extension];
    if (extension !== undefined && swaps !== undefined) {
      const stem = base.slice(0, -extension.length);
      for (const swap of swaps) probes.push(stem + swap);
    }
    probes.push(`${base}.ts`, `${base}.tsx`);
  }
  probes.push(`${directory}index.ts`, `${directory}index.tsx`);

  return probes.find(exists);
}
