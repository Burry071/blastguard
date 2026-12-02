/**
 * Terraform (HCL) extractor: a deterministic block scanner for `resource` blocks (and
 * `data "aws_iam_policy_document"` blocks, which carry IAM statements). Handles comments, quoted and
 * interpolated strings, heredocs, nested blocks, `dynamic` blocks, and a literal `count`. Anything it
 * cannot read with certainty (variables, references, `for_each`, most functions) is `unknown`.
 * Modules are out of scope. Pure: the input is text, the output is data.
 */
import {
  UNKNOWN,
  type IacBlock,
  type IacExtraction,
  type IacField,
  type IacObject,
  type IacResource,
  type IacValue,
} from "./values.js";

type Token =
  | { readonly t: "ident"; readonly text: string; readonly line: number; readonly endLine: number; readonly nl: boolean }
  /** `value` is `undefined` when the string holds an interpolation or directive. */
  | { readonly t: "string"; readonly value: string | undefined; readonly line: number; readonly endLine: number; readonly nl: boolean }
  | { readonly t: "heredoc"; readonly value: string; readonly line: number; readonly endLine: number; readonly nl: boolean }
  | { readonly t: "number"; readonly value: number; readonly line: number; readonly endLine: number; readonly nl: boolean }
  | { readonly t: "punct"; readonly text: string; readonly line: number; readonly endLine: number; readonly nl: boolean }
  | { readonly t: "eof"; readonly line: number; readonly endLine: number; readonly nl: boolean };

const MULTI_PUNCT = ["...", "==", "!=", "<=", ">=", "&&", "||", "=>"] as const;
const SINGLE_PUNCT = "{}[]()<>,=:.?+-*/%!";
const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_-]/;
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

interface LexResult {
  readonly tokens: Token[];
  readonly ok: boolean;
}

function lex(text: string): LexResult {
  const tokens: Token[] = [];
  let ok = true;
  let i = 0;
  let line = 1;
  let nl = false;
  const n = text.length;

  const push = (token: Token): void => {
    tokens.push(token);
    nl = false;
  };

  /** Reads a `"..."` string starting after the opening quote. Returns the decoded value or `undefined`. */
  const readString = (): string | undefined => {
    let value = "";
    let interpolated = false;
    while (i < n) {
      const c = text[i] as string;
      if (c === '"') {
        i += 1;
        return interpolated ? undefined : value;
      }
      if (c === "\n") {
        // Unterminated string: HCL strings cannot span lines.
        ok = false;
        return undefined;
      }
      if (c === "\\") {
        const next = text[i + 1] ?? "";
        const decoded = ESCAPES[next];
        if (decoded !== undefined) {
          value += decoded;
          i += 2;
        } else if (next === "u" || next === "U") {
          const length = next === "u" ? 4 : 8;
          const code = Number.parseInt(text.slice(i + 2, i + 2 + length), 16);
          if (Number.isNaN(code) || code > 0x10ffff) {
            interpolated = true; // undecodable: treat as not literal
            i += 2;
          } else {
            value += String.fromCodePoint(code);
            i += 2 + length;
          }
        } else {
          interpolated = true;
          i += 2;
        }
        continue;
      }
      if ((c === "$" || c === "%") && text[i + 1] === "{") {
        interpolated = true;
        skipTemplate();
        continue;
      }
      if ((c === "$" || c === "%") && text[i + 1] === c && text[i + 2] === "{") {
        // `$${` and `%%{` are escapes for a literal `${` and `%{`.
        value += `${c}{`;
        i += 3;
        continue;
      }
      value += c;
      i += 1;
    }
    ok = false;
    return undefined;
  };

  /** Skips a `${ ... }` or `%{ ... }` template sequence, including nested braces and strings. */
  const skipTemplate = (): void => {
    i += 2; // sigil and `{`
    let depth = 1;
    while (i < n && depth > 0) {
      const c = text[i] as string;
      if (c === "\n") line += 1;
      if (c === '"') {
        i += 1;
        readStringInTemplate();
        continue;
      }
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      i += 1;
    }
  };

  const readStringInTemplate = (): void => {
    while (i < n) {
      const c = text[i] as string;
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === '"') {
        i += 1;
        return;
      }
      if ((c === "$" || c === "%") && text[i + 1] === "{") {
        skipTemplate();
        continue;
      }
      if (c === "\n") line += 1;
      i += 1;
    }
  };

  while (i < n) {
    const c = text[i] as string;

    if (c === "\n") {
      line += 1;
      nl = true;
      i += 1;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i += 1;
      continue;
    }
    if (c === "#" || (c === "/" && text[i + 1] === "/")) {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? n : close + 2;
      if (close === -1) ok = false;
      for (let k = i; k < end; k++) if (text[k] === "\n") line += 1;
      i = end;
      continue;
    }

    const startLine = line;

    if (c === '"') {
      i += 1;
      const value = readString();
      push({ t: "string", value, line: startLine, endLine: line, nl });
      continue;
    }

    if (c === "<" && text[i + 1] === "<" && /[-A-Za-z_]/.test(text[i + 2] ?? "")) {
      const header = /^<<(-?)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/.exec(text.slice(i, i + 200));
      if (header !== null) {
        const indented = header[1] === "-";
        const marker = header[2] as string;
        i += header[0].length; // past the header line's newline
        line += 1; // now on the first content line
        const rows: string[] = [];
        let markerLine = line;
        let closed = false;
        while (i < n) {
          let end = text.indexOf("\n", i);
          if (end === -1) end = n;
          const row = text.slice(i, end).replace(/\r$/, "");
          if (row.trim() === marker) {
            closed = true;
            markerLine = line;
            i = Math.min(end + 1, n);
            if (end < n) line += 1; // the marker line's own newline
            break;
          }
          rows.push(row);
          i = end + 1;
          line += 1;
        }
        if (!closed) ok = false;
        let body = rows;
        if (indented) {
          const indent = (row: string): number => (/^[ \t]*/.exec(row) as RegExpExecArray)[0].length;
          const widths = rows.filter((r) => r.trim() !== "").map(indent);
          const strip = widths.length === 0 ? 0 : Math.min(...widths);
          body = rows.map((r) => r.slice(Math.min(strip, indent(r))));
        }
        push({ t: "heredoc", value: body.join("\n"), line: startLine, endLine: closed ? markerLine : line, nl });
        nl = true; // the closing marker is followed by a real newline
        continue;
      }
    }

    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 64)) as RegExpExecArray;
      i += m[0].length;
      push({ t: "number", value: Number(m[0]), line: startLine, endLine: startLine, nl });
      continue;
    }

    if (IDENT_START.test(c)) {
      const begin = i;
      while (i < n && IDENT_PART.test(text[i] as string)) i += 1;
      push({ t: "ident", text: text.slice(begin, i), line: startLine, endLine: startLine, nl });
      continue;
    }

    const multi = MULTI_PUNCT.find((p) => text.startsWith(p, i));
    if (multi !== undefined) {
      i += multi.length;
      push({ t: "punct", text: multi, line: startLine, endLine: startLine, nl });
      continue;
    }
    if (SINGLE_PUNCT.includes(c)) {
      i += 1;
      push({ t: "punct", text: c, line: startLine, endLine: startLine, nl });
      continue;
    }

    ok = false;
    i += 1; // a character HCL does not use: skip it and report the file as not clean
  }

  push({ t: "eof", line, endLine: line, nl: true });
  return { tokens, ok };
}

const PASS_THROUGH_FUNCTIONS: ReadonlySet<string> = new Set(["jsonencode", "tolist", "toset", "tomap", "tostring", "tonumber", "tobool"]);
const BINARY_OPERATORS: ReadonlySet<string> = new Set(["==", "!=", "<", ">", "<=", ">=", "&&", "||", "+", "-", "*", "/", "%"]);

class Parser {
  private pos = 0;
  ok: boolean;
  /** Whether a newline ends an expression (statement and object-item context) or is whitespace (brackets). */
  private sensitive = true;
  private readonly tokens: readonly Token[];

  constructor(tokens: readonly Token[], lexOk: boolean) {
    this.tokens = tokens;
    this.ok = lexOk;
  }

  private peek(offset = 0): Token {
    return (this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)] ?? this.tokens[this.tokens.length - 1]) as Token;
  }

  private next(): Token {
    const token = this.peek();
    if (token.t !== "eof") this.pos += 1;
    return token;
  }

  private isPunct(token: Token, text: string): boolean {
    return token.t === "punct" && token.text === text;
  }

  private fail(): void {
    this.ok = false;
  }

  private lastLine(): number {
    return (this.tokens[Math.max(0, this.pos - 1)] as Token).endLine;
  }

  /** Parses statements until the closing `}` (consumed) or the end of the file when `nested` is false. */
  parseBody(nested: boolean, startLine: number): IacObject {
    const fields = new Map<string, IacField>();
    const blocks: IacBlock[] = [];
    let blocksComplete = true;

    for (;;) {
      const token = this.peek();
      if (token.t === "eof") {
        if (nested) this.fail();
        break;
      }
      if (this.isPunct(token, "}")) {
        if (nested) {
          this.next();
        } else {
          this.fail();
          this.next();
          continue;
        }
        break;
      }
      if (token.t !== "ident") {
        this.fail();
        this.next();
        continue;
      }

      this.next();
      const afterName = this.peek();
      if (this.isPunct(afterName, "=")) {
        this.next();
        const value = this.parseExpression();
        if (!fields.has(token.text)) fields.set(token.text, { value, line: token.line, endLine: Math.max(token.line, this.lastLine()) });
        continue;
      }

      // A block: `type "label" label { ... }`, with labels on the same line as the type.
      const labels: string[] = [];
      let labelsKnown = true;
      while ((this.peek().t === "string" || this.peek().t === "ident") && !this.peek().nl) {
        const label = this.next();
        if (label.t === "string") {
          if (label.value === undefined) labelsKnown = false;
          else labels.push(label.value);
        } else if (label.t === "ident") {
          labels.push(label.text);
        }
      }
      if (!this.isPunct(this.peek(), "{")) {
        this.fail();
        continue;
      }
      this.next();
      const inner = this.parseBody(true, token.line);
      const endLine = Math.max(token.line, this.lastLine());
      if (token.text === "dynamic" || !labelsKnown) {
        blocksComplete = false; // generated blocks are invisible to a static reader
      } else {
        blocks.push({ ...inner, type: token.text, labels, startLine: token.line, endLine });
      }
    }

    return {
      fields,
      blocks,
      complete: this.ok,
      blocksComplete: blocksComplete && this.ok,
      startLine,
      endLine: Math.max(startLine, this.lastLine()),
    };
  }

  // ---- Expressions ------------------------------------------------------------------------

  parseExpression(): IacValue {
    let value = this.parseOperand();
    for (;;) {
      const token = this.peek();
      if (this.sensitive && token.nl) break;
      if (token.t === "punct" && BINARY_OPERATORS.has(token.text)) {
        this.next();
        this.parseOperand();
        value = UNKNOWN;
      } else if (this.isPunct(token, "?")) {
        this.next();
        this.parseExpression();
        if (this.isPunct(this.peek(), ":")) this.next();
        else this.fail();
        this.parseExpression();
        value = UNKNOWN;
      } else {
        break;
      }
    }
    return value;
  }

  /** A primary expression followed by any attribute, index, or splat accesses. */
  private parseOperand(): IacValue {
    let value = this.parsePrimary();
    for (;;) {
      const token = this.peek();
      if (this.sensitive && token.nl) break;
      if (this.isPunct(token, ".")) {
        this.next();
        const part = this.next();
        if (!(part.t === "ident" || part.t === "number" || this.isPunct(part, "*"))) this.fail();
        value = UNKNOWN;
      } else if (this.isPunct(token, "[")) {
        this.next();
        this.withSensitivity(false, () => {
          if (this.isPunct(this.peek(), "*")) this.next();
          else this.parseExpression();
        });
        if (this.isPunct(this.peek(), "]")) this.next();
        else this.fail();
        value = UNKNOWN;
      } else {
        break;
      }
    }
    return value;
  }

  private withSensitivity<T>(sensitive: boolean, run: () => T): T {
    const saved = this.sensitive;
    this.sensitive = sensitive;
    try {
      return run();
    } finally {
      this.sensitive = saved;
    }
  }

  private parsePrimary(): IacValue {
    const token = this.next();
    switch (token.t) {
      case "string":
        return token.value === undefined ? UNKNOWN : { kind: "string", value: token.value };
      case "heredoc":
        return { kind: "string", value: token.value };
      case "number":
        return { kind: "number", value: token.value };
      case "ident":
        return this.parseIdentifier(token.text);
      case "eof":
        this.fail();
        return UNKNOWN;
      case "punct":
        break;
    }

    switch (token.text) {
      case "(": {
        const inner = this.withSensitivity(false, () => this.parseExpression());
        if (this.isPunct(this.peek(), ")")) this.next();
        else this.fail();
        return inner;
      }
      case "[":
        return this.parseTuple();
      case "{":
        return this.parseObject();
      case "-": {
        const operand = this.peek();
        const value = this.parseOperand();
        return operand.t === "number" && value.kind === "number" ? { kind: "number", value: -value.value } : UNKNOWN;
      }
      case "!":
        this.parseOperand();
        return UNKNOWN;
      default:
        this.fail();
        return UNKNOWN;
    }
  }

  private parseIdentifier(name: string): IacValue {
    if (name === "true") return { kind: "boolean", value: true };
    if (name === "false") return { kind: "boolean", value: false };
    if (name === "null") return UNKNOWN;

    const open = this.peek();
    if (this.isPunct(open, "(") && !open.nl) {
      this.next();
      const args = this.withSensitivity(false, () => {
        const values: IacValue[] = [];
        while (!this.isPunct(this.peek(), ")") && this.peek().t !== "eof") {
          values.push(this.parseExpression());
          if (this.isPunct(this.peek(), "...")) this.next();
          if (this.isPunct(this.peek(), ",")) this.next();
          else break;
        }
        return values;
      });
      if (this.isPunct(this.peek(), ")")) this.next();
      else this.fail();
      return PASS_THROUGH_FUNCTIONS.has(name) && args.length > 0 ? (args[0] as IacValue) : UNKNOWN;
    }
    return UNKNOWN; // a reference such as var.name or aws_vpc.main.id; accesses are consumed by parseOperand
  }

  private parseTuple(): IacValue {
    return this.withSensitivity(false, () => {
      if (this.peek().t === "ident" && (this.peek() as { text: string }).text === "for") {
        this.skipToCloser("[", "]");
        return UNKNOWN;
      }
      const items: IacValue[] = [];
      while (!this.isPunct(this.peek(), "]") && this.peek().t !== "eof") {
        items.push(this.parseExpression());
        if (this.isPunct(this.peek(), ",")) this.next();
        else break;
      }
      if (this.isPunct(this.peek(), "]")) this.next();
      else this.fail();
      return { kind: "list", items, complete: true };
    });
  }

  private parseObject(): IacValue {
    const startLine = this.lastLine();
    if (this.peek().t === "ident" && (this.peek() as { text: string }).text === "for") {
      this.skipToCloser("{", "}");
      return UNKNOWN;
    }
    return this.withSensitivity(true, () => {
      const fields = new Map<string, IacField>();
      let complete = true;
      while (!this.isPunct(this.peek(), "}") && this.peek().t !== "eof") {
        const keyToken = this.next();
        let key: string | undefined;
        if (keyToken.t === "ident") key = keyToken.text;
        else if (keyToken.t === "string") key = keyToken.value;
        else if (keyToken.t === "number") key = String(keyToken.value);
        else if (this.isPunct(keyToken, "(")) {
          this.withSensitivity(false, () => this.parseExpression());
          if (this.isPunct(this.peek(), ")")) this.next();
          else this.fail();
        } else {
          this.fail();
          continue;
        }
        const separator = this.peek();
        if (this.isPunct(separator, "=") || this.isPunct(separator, ":")) this.next();
        else this.fail();
        const value = this.parseExpression();
        if (key === undefined) complete = false;
        else if (!fields.has(key)) fields.set(key, { value, line: keyToken.line, endLine: Math.max(keyToken.line, this.lastLine()) });
        if (this.isPunct(this.peek(), ",")) this.next();
      }
      if (this.isPunct(this.peek(), "}")) this.next();
      else this.fail();
      return {
        kind: "object",
        object: {
          fields,
          blocks: [],
          complete: complete && this.ok,
          blocksComplete: true,
          startLine,
          endLine: Math.max(startLine, this.lastLine()),
        },
      };
    });
  }

  /** Skips a `for` expression up to and including its closing bracket. */
  private skipToCloser(open: string, close: string): void {
    let depth = 1;
    while (depth > 0 && this.peek().t !== "eof") {
      const token = this.next();
      if (this.isPunct(token, open)) depth += 1;
      else if (this.isPunct(token, close)) depth -= 1;
    }
    if (depth > 0) this.fail();
  }

  // ---- Top level ----------------------------------------------------------------------------

  /** Reads `resource` blocks (and IAM policy document data blocks) from the file's top level. */
  parseFile(): IacExtraction {
    const resources: IacResource[] = [];

    for (;;) {
      const token = this.peek();
      if (token.t === "eof") break;
      if (token.t !== "ident") {
        this.fail();
        this.next();
        continue;
      }
      this.next();
      if (this.isPunct(this.peek(), "=")) {
        this.next();
        this.parseExpression();
        continue;
      }

      const labels: string[] = [];
      while ((this.peek().t === "string" || this.peek().t === "ident") && !this.peek().nl) {
        const label = this.next();
        if (label.t === "string" && label.value !== undefined) labels.push(label.value);
        else if (label.t === "ident") labels.push(label.text);
      }
      if (!this.isPunct(this.peek(), "{")) {
        this.fail();
        continue;
      }
      this.next();
      const kindOfBlock = token.text;
      const wanted =
        (kindOfBlock === "resource" && labels.length === 2) ||
        (kindOfBlock === "data" && labels.length === 2 && labels[0] === "aws_iam_policy_document");
      if (!wanted) {
        this.skipBlockBody();
        continue;
      }

      const body = this.parseBody(true, token.line);
      const endLine = Math.max(token.line, this.lastLine());
      const kind = kindOfBlock === "data" ? `data.${labels[0] as string}` : (labels[0] as string);
      resources.push({
        language: "terraform",
        kind,
        id: labels[1],
        startLine: token.line,
        endLine,
        props: { ...body, startLine: token.line, endLine },
        quantity: quantityOf(body),
      });
    }

    return { resources, calls: [], ok: this.ok };
  }

  /** Skips a block body whose opening brace was just consumed. */
  private skipBlockBody(): void {
    let depth = 1;
    while (depth > 0 && this.peek().t !== "eof") {
      const token = this.next();
      if (this.isPunct(token, "{")) depth += 1;
      else if (this.isPunct(token, "}")) depth -= 1;
    }
    if (depth > 0) this.fail();
  }
}

/** A literal `count`, or 1 when absent. `for_each` and any non-literal `count` make the quantity unknown. */
function quantityOf(body: IacObject): number | undefined {
  if (body.fields.has("for_each")) return undefined;
  const count = body.fields.get("count");
  if (count === undefined) return 1;
  const value = count.value;
  return value.kind === "number" && Number.isInteger(value.value) && value.value >= 0 ? value.value : undefined;
}

export function extractTerraform(text: string): IacExtraction {
  const { tokens, ok } = lex(text);
  return new Parser(tokens, ok).parseFile();
}
