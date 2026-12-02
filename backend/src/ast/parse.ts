/**
 * Syntactic TypeScript analysis with the TypeScript 6 compiler API (`@typescript/typescript6`).
 * No `Program` and no type checker: every fact below is read straight from the syntax tree, so the
 * result is deterministic and a rule built on it only fires on what the syntax proves.
 * Pure: the input is text, the output is data.
 */
import ts from "@typescript/typescript6";
import { lineNumberAt, lineStarts } from "../text.js";

/** One module specifier found by the cheap import scan. `line` is the line of the specifier string. */
export interface ImportRef {
  readonly specifier: string;
  readonly line: number;
}

/**
 * Every static import, `export ... from`, `import x = require()`, and string-literal `import()` in
 * the file, in source order. Uses `ts.preProcessFile` (a token scan, no tree), so it is cheap enough
 * to run on every source file in the repository.
 */
export function indexImports(text: string): ImportRef[] {
  const starts = lineStarts(text);
  return ts
    .preProcessFile(text, true, false)
    .importedFiles.map((ref) => ({ specifier: ref.fileName, line: lineNumberAt(starts, ref.pos) }));
}

export interface ImportBinding {
  /** Name bound in the importing file (for a re-export, the exported name). */
  readonly local: string;
  readonly kind: "named" | "default" | "namespace";
  /** The export name read from the target: the name before `as`, `default`, or `*` for a namespace. */
  readonly imported: string;
  /** Line of the binding identifier. */
  readonly line: number;
}

export interface ImportRecord {
  readonly specifier: string;
  /** Line of the module specifier string. */
  readonly line: number;
  /** `import` binds local names; `reexport` and `require` are recorded so importers can be counted. */
  readonly form: "import" | "reexport" | "require";
  readonly bindings: readonly ImportBinding[];
}

export interface Signature {
  /** First line of the declaration that owns the signature. */
  readonly startLine: number;
  /** Line where the body starts, so every line of the parameter list is inside the range. */
  readonly endLine: number;
  /** Fewest arguments a call may pass. */
  readonly min: number;
  /** Most arguments a call may pass; `Infinity` with a rest parameter. */
  readonly max: number;
}

export interface ExportInfo {
  readonly name: string;
  /** Whole declaration, first to last line. */
  readonly startLine: number;
  readonly endLine: number;
  /** Present only for a function whose parameter list is certain from syntax. */
  readonly signature?: Signature;
}

export interface CallRecord {
  /** `name` or `namespace.member`. Only calls rooted at an import binding are recorded. */
  readonly callee: string;
  readonly line: number;
  readonly argCount: number;
  readonly hasSpread: boolean;
}

export interface ParsedModule {
  readonly imports: readonly ImportRecord[];
  readonly exports: ReadonlyMap<string, ExportInfo>;
  /**
   * The export list cannot be proven complete: `export * from`, `export =`, or a file with syntax
   * errors. Rules that need to know a name is absent skip such modules.
   */
  readonly openExports: boolean;
  readonly calls: readonly CallRecord[];
  /** Names declared in the file besides imports. A call through such a name is never attributed to an import. */
  readonly shadowed: ReadonlySet<string>;
  readonly hasSyntaxErrors: boolean;
}

interface LocalDecl {
  startLine: number;
  endLine: number;
  signature: Signature | undefined;
  declarations: number;
}

interface ExportMarker {
  readonly exported: string;
  /** Key into the local declaration table, or `undefined` when the export is not a local declaration. */
  readonly local: string | undefined;
  /** Used when `local` is missing: the line of the export itself. */
  readonly line: number;
}

const ANONYMOUS_DEFAULT = "\0default";

export function parseModule(path: string, text: string): ParsedModule {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
  const starts = lineStarts(text);
  const lineOf = (pos: number): number => lineNumberAt(starts, pos);
  const startLineOf = (node: ts.Node): number => lineOf(node.getStart(sf));
  const endLineOf = (node: ts.Node): number => lineOf(Math.max(node.getStart(sf), node.end - 1));

  const hasSyntaxErrors =
    ((sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0) > 0;

  const imports: ImportRecord[] = [];
  const locals = new Map<string, LocalDecl>();
  const markers: ExportMarker[] = [];
  let openExports = hasSyntaxErrors;

  const declareLocal = (name: string, node: ts.Node, signature: Signature | undefined): void => {
    const startLine = startLineOf(node);
    const endLine = endLineOf(node);
    const existing = locals.get(name);
    if (existing === undefined) {
      locals.set(name, { startLine, endLine, signature, declarations: 1 });
      return;
    }
    // Overloads and declaration merging: the arity is no longer certain.
    existing.startLine = Math.min(existing.startLine, startLine);
    existing.endLine = Math.max(existing.endLine, endLine);
    existing.signature = undefined;
    existing.declarations += 1;
  };

  const signatureOf = (fn: FunctionLike, owner: ts.Node): Signature => {
    const startLine = startLineOf(owner);
    // The range runs to the closing parenthesis, so deleting a trailing parameter line is inside it.
    const closeParen = fn.getChildren(sf).find((child) => child.kind === ts.SyntaxKind.CloseParenToken);
    const endPos = closeParen === undefined ? fn.parameters.end : closeParen.getStart(sf);
    return { startLine, endLine: Math.max(startLine, lineOf(endPos)), ...arityOf(fn) };
  };

  // ---- Pass 1: top-level imports, local declarations, and `export` modifiers -------------------
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      imports.push({
        specifier: statement.moduleSpecifier.text,
        line: startLineOf(statement.moduleSpecifier),
        form: "import",
        bindings: importBindings(statement, sf, lineOf),
      });
    } else if (ts.isImportEqualsDeclaration(statement)) {
      const reference = statement.moduleReference;
      if (ts.isExternalModuleReference(reference) && ts.isStringLiteral(reference.expression)) {
        imports.push({
          specifier: reference.expression.text,
          line: startLineOf(reference.expression),
          form: "require",
          bindings: [{ local: statement.name.text, kind: "namespace", imported: "*", line: startLineOf(statement.name) }],
        });
      }
      if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
        markers.push({ exported: statement.name.text, local: undefined, line: startLineOf(statement) });
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? ANONYMOUS_DEFAULT;
      const signature = statement.body === undefined ? undefined : signatureOf(statement, statement);
      declareLocal(name, statement, signature);
      addModifierExport(markers, statement, name, startLineOf(statement));
    } else if (
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      const name = statement.name?.text ?? ANONYMOUS_DEFAULT;
      declareLocal(name, statement, undefined);
      addModifierExport(markers, statement, name, startLineOf(statement));
    } else if (ts.isModuleDeclaration(statement)) {
      if (!ts.isIdentifier(statement.name)) continue;
      declareLocal(statement.name.text, statement, undefined);
      addModifierExport(markers, statement, statement.name.text, startLineOf(statement));
    } else if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      for (const declaration of statement.declarationList.declarations) {
        const fn = isConst && declaration.type === undefined ? functionInitializer(declaration.initializer) : undefined;
        for (const name of bindingNames(declaration.name)) {
          declareLocal(name, statement, fn === undefined ? undefined : signatureOf(fn, statement));
          if (exported) markers.push({ exported: name, local: name, line: startLineOf(statement) });
        }
      }
    }
  }

  // ---- Pass 2: export lists, `export default <expression>`, and re-exports --------------------
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier;
      const clause = statement.exportClause;
      if (from !== undefined && ts.isStringLiteral(from)) {
        const bindings: ImportBinding[] = [];
        if (clause === undefined) {
          openExports = true; // export * from "..."
        } else if (ts.isNamespaceExport(clause)) {
          markers.push({ exported: clause.name.text, local: undefined, line: startLineOf(clause) });
        } else {
          for (const element of clause.elements) {
            const imported = (element.propertyName ?? element.name).text;
            const line = startLineOf(element);
            markers.push({ exported: element.name.text, local: undefined, line });
            bindings.push({
              local: element.name.text,
              kind: imported === "default" ? "default" : "named",
              imported,
              line,
            });
          }
        }
        imports.push({ specifier: from.text, line: startLineOf(from), form: "reexport", bindings });
      } else if (clause !== undefined && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          markers.push({
            exported: element.name.text,
            local: (element.propertyName ?? element.name).text,
            line: startLineOf(element),
          });
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals === true) {
        openExports = true;
        continue;
      }
      const expression = unwrap(statement.expression);
      if (ts.isIdentifier(expression)) {
        markers.push({ exported: "default", local: expression.text, line: startLineOf(statement) });
      } else {
        const fn = functionInitializer(expression);
        declareLocal(ANONYMOUS_DEFAULT, statement, fn === undefined ? undefined : signatureOf(fn, statement));
        markers.push({ exported: "default", local: ANONYMOUS_DEFAULT, line: startLineOf(statement) });
      }
    }
  }

  const exports = new Map<string, ExportInfo>();
  for (const marker of markers) {
    if (exports.has(marker.exported)) continue;
    const local = marker.local === undefined ? undefined : locals.get(marker.local);
    exports.set(
      marker.exported,
      local === undefined
        ? { name: marker.exported, startLine: marker.line, endLine: marker.line }
        : {
            name: marker.exported,
            startLine: local.startLine,
            endLine: local.endLine,
            ...(local.signature === undefined ? {} : { signature: local.signature }),
          },
    );
  }

  // ---- Pass 3: calls rooted at an import binding, and every locally declared name -------------
  const importLocals = new Set<string>();
  for (const record of imports) {
    if (record.form === "reexport") continue;
    for (const binding of record.bindings) importLocals.add(binding.local);
  }
  const shadowed = new Set<string>();
  const calls: CallRecord[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      for (const name of bindingNames(node.name)) shadowed.add(name);
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node) ||
        ts.isEnumDeclaration(node)) &&
      node.name !== undefined
    ) {
      shadowed.add(node.name.text);
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      shadowed.add(node.name.text);
    } else if (ts.isCallExpression(node)) {
      const callee = calleeText(node.expression);
      if (callee !== undefined && importLocals.has(callee.root)) {
        calls.push({
          callee: callee.text,
          line: startLineOf(node.expression),
          argCount: node.arguments.length,
          hasSpread: node.arguments.some(ts.isSpreadElement),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);

  return { imports, exports, openExports, calls, shadowed, hasSyntaxErrors };
}

function addModifierExport(markers: ExportMarker[], node: ts.Node, localName: string, line: number): void {
  if (!hasModifier(node, ts.SyntaxKind.ExportKeyword)) return;
  const exported = hasModifier(node, ts.SyntaxKind.DefaultKeyword) ? "default" : localName;
  markers.push({ exported, local: localName, line });
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

function importBindings(
  declaration: ts.ImportDeclaration,
  sf: ts.SourceFile,
  lineOf: (pos: number) => number,
): ImportBinding[] {
  const clause = declaration.importClause;
  if (clause === undefined) return [];
  const bindings: ImportBinding[] = [];
  if (clause.name !== undefined) {
    bindings.push({ local: clause.name.text, kind: "default", imported: "default", line: lineOf(clause.name.getStart(sf)) });
  }
  const named = clause.namedBindings;
  if (named === undefined) return bindings;
  if (ts.isNamespaceImport(named)) {
    bindings.push({ local: named.name.text, kind: "namespace", imported: "*", line: lineOf(named.name.getStart(sf)) });
    return bindings;
  }
  for (const element of named.elements) {
    const imported = (element.propertyName ?? element.name).text;
    bindings.push({
      local: element.name.text,
      kind: imported === "default" ? "default" : "named",
      imported,
      line: lineOf(element.name.getStart(sf)),
    });
  }
  return bindings;
}

/** Strips parentheses so `((a) => a)` is read as the arrow function. */
function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

type FunctionInitializer = ts.ArrowFunction | ts.FunctionExpression;
type FunctionLike = ts.FunctionDeclaration | FunctionInitializer;

/** An arrow function or function expression, but nothing wrapped around it (`as`, a call, `satisfies`). */
function functionInitializer(expression: ts.Expression | undefined): FunctionInitializer | undefined {
  if (expression === undefined) return undefined;
  const inner = unwrap(expression);
  return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner) ? inner : undefined;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const names: string[] = [];
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) names.push(...bindingNames(element.name));
  }
  return names;
}

/**
 * A type a caller may satisfy by passing nothing: `void`, a union containing it, or one of the
 * function's own type parameters (which a caller may instantiate as `void`).
 */
function isOmissibleType(type: ts.TypeNode, typeParameters: ReadonlySet<string>): boolean {
  if (type.kind === ts.SyntaxKind.VoidKeyword) return true;
  if (ts.isParenthesizedTypeNode(type)) return isOmissibleType(type.type, typeParameters);
  if (ts.isUnionTypeNode(type)) return type.types.some((member) => isOmissibleType(member, typeParameters));
  return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && typeParameters.has(type.typeName.text);
}

/**
 * Argument counts a call may pass. A parameter is required unless it is optional (`?`), has a default,
 * or is a trailing parameter a caller may omit (see `isOmissibleType`). A `this` parameter is not an
 * argument. A rest parameter makes the maximum unbounded.
 */
function arityOf(fn: FunctionLike): { min: number; max: number } {
  const typeParameters = new Set((fn.typeParameters ?? []).map((parameter) => parameter.name.text));
  let count = 0;
  let min = 0;
  let rest = false;
  const omissible: boolean[] = [];
  for (const parameter of fn.parameters) {
    if (ts.isIdentifier(parameter.name) && parameter.name.text === "this") continue;
    if (parameter.dotDotDotToken !== undefined) {
      rest = true;
      continue;
    }
    count += 1;
    omissible.push(parameter.type !== undefined && isOmissibleType(parameter.type, typeParameters));
    if (parameter.questionToken === undefined && parameter.initializer === undefined) min = count;
  }
  while (min > 0 && omissible[min - 1] === true) min -= 1;
  return { min, max: rest ? Number.POSITIVE_INFINITY : count };
}

/** `foo` or `ns.member`, with the identifier the call is rooted at. Anything else is not tracked. */
function calleeText(expression: ts.Expression): { text: string; root: string } | undefined {
  if (ts.isIdentifier(expression)) return { text: expression.text, root: expression.text };
  if (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    ts.isIdentifier(expression.name)
  ) {
    return { text: `${expression.expression.text}.${expression.name.text}`, root: expression.expression.text };
  }
  return undefined;
}
