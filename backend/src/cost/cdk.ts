/**
 * AWS CDK (TypeScript) extractor. Finds `new X(scope, id, props)` where `X` resolves, through the
 * file's own imports, to a construct in `aws-cdk-lib`, and reads literal props. Analysis is syntactic:
 * anything that is not a literal or a known enum-style access (`ec2.InstanceClass.T3`) is `unknown`,
 * and a rule never guesses at an unknown. Pure: the input is text, the output is data.
 */
import ts from "@typescript/typescript6";
import { lineNumberAt, lineStarts } from "../text.js";
import {
  EMPTY_EXTRACTION,
  UNKNOWN,
  type IacCall,
  type IacExtraction,
  type IacField,
  type IacObject,
  type IacResource,
  type IacValue,
} from "./values.js";

/** Methods the security rules read. The receiver is not checked: the arguments are what matter. */
const TRACKED_METHODS: ReadonlySet<string> = new Set(["addIngressRule", "allowFrom", "allowFromAnyIpv4"]);

const CDK_LIB = "aws-cdk-lib";

type ImportEntry =
  | { readonly type: "service"; readonly service: string }
  | { readonly type: "root" }
  | { readonly type: "symbol"; readonly service: string; readonly name: string };

/** `aws_ec2`, `aws-ec2`, and `aws-elasticloadbalancingv2` all become the short names the rules use. */
export function canonicalService(raw: string): string {
  const name = raw.replace(/^aws[-_]/, "").replace(/-/g, "");
  return name === "elasticloadbalancingv2" ? "elbv2" : name;
}

/** Whether the file imports anything from `aws-cdk-lib`, so non-CDK TypeScript is skipped cheaply. */
export function importsCdk(text: string): boolean {
  return text.includes(CDK_LIB);
}

function collectImports(sf: ts.SourceFile): Map<string, ImportEntry> {
  const table = new Map<string, ImportEntry>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (specifier !== CDK_LIB && !specifier.startsWith(`${CDK_LIB}/`)) continue;
    const service = specifier === CDK_LIB ? undefined : canonicalService(specifier.slice(CDK_LIB.length + 1));
    const clause = statement.importClause;
    if (clause === undefined) continue;

    if (clause.name !== undefined && service !== undefined) {
      table.set(clause.name.text, { type: "service", service });
    }
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      table.set(bindings.name.text, service === undefined ? { type: "root" } : { type: "service", service });
      continue;
    }
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const local = element.name.text;
      if (service === undefined) {
        // `import { aws_ec2 as ec2 } from "aws-cdk-lib"` is a service namespace; `{ Stack }` is a core symbol.
        table.set(local, /^aws_/.test(imported) ? { type: "service", service: canonicalService(imported) } : { type: "symbol", service: "core", name: imported });
      } else {
        table.set(local, { type: "symbol", service, name: imported });
      }
    }
  }
  return table;
}

/** `a.b.c` as its parts, or `undefined` for anything that is not a plain identifier chain. */
function chain(expression: ts.Expression): string[] | undefined {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)) {
    const head = chain(expression.expression);
    return head === undefined ? undefined : [...head, expression.name.text];
  }
  return undefined;
}

export function extractCdk(path: string, text: string): IacExtraction {
  if (!importsCdk(text)) return EMPTY_EXTRACTION;

  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
  const ok = ((sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0) === 0;
  const imports = collectImports(sf);
  if (imports.size === 0) return { resources: [], calls: [], ok };

  const starts = lineStarts(text);
  const lineOf = (pos: number): number => lineNumberAt(starts, pos);
  const startLine = (node: ts.Node): number => lineOf(node.getStart(sf));
  const endLine = (node: ts.Node): number => lineOf(Math.max(node.getStart(sf), node.end - 1));

  /** Canonical `service.Class.member` path of an identifier chain rooted at an `aws-cdk-lib` import. */
  const canonical = (expression: ts.Expression): string[] | undefined => {
    const parts = chain(expression);
    const root = parts?.[0];
    if (parts === undefined || root === undefined) return undefined;
    const entry = imports.get(root);
    if (entry === undefined) return undefined;
    const rest = parts.slice(1);
    if (entry.type === "service") return [entry.service, ...rest];
    if (entry.type === "symbol") return [entry.service, entry.name, ...rest];
    const [first, ...others] = rest;
    if (first === undefined) return undefined;
    return /^aws_/.test(first) ? [canonicalService(first), ...others] : ["core", first, ...others];
  };

  const unwrap = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    for (;;) {
      if (
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isNonNullExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isTypeAssertionExpression(current)
      ) {
        current = current.expression;
      } else {
        return current;
      }
    }
  };

  const toValue = (input: ts.Expression): IacValue => {
    const expression = unwrap(input);
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return { kind: "string", value: expression.text };
    }
    if (ts.isNumericLiteral(expression)) return { kind: "number", value: Number(expression.text) };
    if (
      ts.isPrefixUnaryExpression(expression) &&
      expression.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(expression.operand)
    ) {
      return { kind: "number", value: -Number(expression.operand.text) };
    }
    if (expression.kind === ts.SyntaxKind.TrueKeyword) return { kind: "boolean", value: true };
    if (expression.kind === ts.SyntaxKind.FalseKeyword) return { kind: "boolean", value: false };
    if (ts.isArrayLiteralExpression(expression)) {
      let complete = true;
      const items = expression.elements.map((element): IacValue => {
        if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) {
          complete = false;
          return UNKNOWN;
        }
        return toValue(element);
      });
      return { kind: "list", items, complete };
    }
    if (ts.isObjectLiteralExpression(expression)) return { kind: "object", object: toObject(expression) };
    if (ts.isNewExpression(expression) || ts.isCallExpression(expression)) {
      const callee = canonical(expression.expression);
      if (callee === undefined) return UNKNOWN;
      const args = (expression.arguments ?? []).map((arg) => (ts.isSpreadElement(arg) ? UNKNOWN : toValue(arg)));
      return { kind: "call", callee: callee.join("."), args, isNew: ts.isNewExpression(expression) };
    }
    if (ts.isPropertyAccessExpression(expression)) {
      const path = canonical(expression);
      return path === undefined || path.length < 2 ? UNKNOWN : { kind: "member", path };
    }
    return UNKNOWN;
  };

  const toObject = (literal: ts.ObjectLiteralExpression): IacObject => {
    const fields = new Map<string, IacField>();
    let complete = true;
    for (const property of literal.properties) {
      if (ts.isSpreadAssignment(property)) {
        complete = false;
        continue;
      }
      const name = property.name;
      let key: string | undefined;
      if (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) {
        key = name.text;
      } else if (name !== undefined && ts.isNoSubstitutionTemplateLiteral(name)) {
        key = name.text;
      }
      if (key === undefined) {
        complete = false;
        continue;
      }
      const value = ts.isPropertyAssignment(property) ? toValue(property.initializer) : UNKNOWN;
      if (!fields.has(key)) fields.set(key, { value, line: startLine(property), endLine: endLine(property) });
    }
    return { fields, blocks: [], complete, blocksComplete: true, startLine: startLine(literal), endLine: endLine(literal) };
  };

  const unknownObject = (node: ts.Node): IacObject => ({
    fields: new Map(),
    blocks: [],
    complete: false,
    blocksComplete: true,
    startLine: startLine(node),
    endLine: endLine(node),
  });

  const resources: IacResource[] = [];
  const calls: IacCall[] = [];

  const visit = (node: ts.Node, uncertain: boolean): void => {
    if (ts.isNewExpression(node)) {
      const path = canonical(node.expression);
      if (path !== undefined && path.length >= 2 && path[0] !== "core") {
        const args = node.arguments ?? [];
        const idArg = args[1];
        const id = idArg !== undefined && (ts.isStringLiteral(idArg) || ts.isNoSubstitutionTemplateLiteral(idArg)) ? idArg.text : undefined;
        const last = args[args.length - 1];
        const propsArg = last === undefined ? undefined : unwrap(last);
        const props =
          propsArg !== undefined && ts.isObjectLiteralExpression(propsArg)
            ? toObject(propsArg)
            : args.length >= 3
              ? unknownObject(node)
              : { ...unknownObject(node), complete: true };
        resources.push({
          language: "cdk",
          kind: path.join("."),
          id,
          startLine: startLine(node),
          endLine: endLine(node),
          props,
          quantity: uncertain ? undefined : 1,
        });
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      TRACKED_METHODS.has(node.expression.name.text)
    ) {
      calls.push({
        method: node.expression.name.text,
        args: node.arguments.map((arg) => (ts.isSpreadElement(arg) ? UNKNOWN : toValue(arg))),
        line: startLine(node),
        endLine: endLine(node),
      });
    }

    ts.forEachChild(node, (child) => visit(child, uncertain || isUncertainChild(node, child)));
  };
  visit(sf, false);

  return { resources, calls, ok };
}

/**
 * Whether `child` runs zero or many times, or only sometimes, so a construct created inside it has an
 * unknown count: a loop body, a branch, the right side of `&&`/`||`/`??`, or a callback argument.
 */
function isUncertainChild(parent: ts.Node, child: ts.Node): boolean {
  if (ts.isForStatement(parent) || ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
    return child === parent.statement;
  }
  if (ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return child === parent.statement;
  if (ts.isIfStatement(parent)) return child === parent.thenStatement || child === parent.elseStatement;
  if (ts.isConditionalExpression(parent)) return child === parent.whenTrue || child === parent.whenFalse;
  if (ts.isCaseClause(parent) || ts.isDefaultClause(parent)) return true;
  if (ts.isBinaryExpression(parent)) {
    const operator = parent.operatorToken.kind;
    return (
      child === parent.right &&
      (operator === ts.SyntaxKind.AmpersandAmpersandToken ||
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken)
    );
  }
  if ((ts.isArrowFunction(child) || ts.isFunctionExpression(child)) && (ts.isCallExpression(parent) || ts.isNewExpression(parent))) {
    return parent.arguments?.includes(child as ts.Expression) ?? false;
  }
  return false;
}
