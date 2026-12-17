/**
 * Evaluates the GitHub Actions expressions the workflows use, so a test can run a condition against
 * a context instead of comparing its text. It covers literals, context property access, `!`, `==`,
 * `!=`, `&&`, `||`, parentheses and `startsWith`, with GitHub's rules: strings compare ignoring case,
 * other mixed types compare as numbers, a property of a missing value is null, and `&&` and `||`
 * return one of their operands. Anything else throws, so a workflow that starts using more fails its
 * test rather than being evaluated wrongly.
 */

export type Value = string | number | boolean | null | Scope;

export interface Scope {
  readonly [name: string]: Value | undefined;
}

interface Token {
  kind: "string" | "number" | "name" | "op";
  text: string;
}

const PATTERNS: [Token["kind"], RegExp][] = [
  ["string", /^'((?:[^']|'')*)'/],
  ["number", /^\d+(?:\.\d+)?/],
  ["name", /^[A-Za-z_][A-Za-z0-9_-]*/],
  ["op", /^(?:==|!=|&&|\|\||[!().,])/],
];

function nextToken(rest: string): [Token, number] {
  for (const [kind, pattern] of PATTERNS) {
    const match = pattern.exec(rest);
    if (match === null) continue;
    return [{ kind, text: kind === "string" ? (match[1] ?? "").replaceAll("''", "'") : match[0] }, match[0].length];
  }
  throw new Error(`cannot read the expression at: ${rest}`);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let rest = source.trimStart();
  while (rest !== "") {
    const [token, length] = nextToken(rest);
    tokens.push(token);
    rest = rest.slice(length).trimStart();
  }
  return tokens;
}

function isScope(value: Value): value is Scope {
  return Object(value) === value;
}

function isText(value: Value): value is string {
  return !isScope(value) && value === String(value);
}

function isNumber(value: Value): value is number {
  return value === Number(value) || Number.isNaN(value);
}

function toNumber(value: Value): number {
  if (value === null) return 0;
  if (value === true) return 1;
  if (value === false) return 0;
  if (isNumber(value)) return value;
  if (isText(value)) return value.trim() === "" ? 0 : Number(value);
  return Number.NaN;
}

function truthy(value: Value): boolean {
  if (value === null || value === false || value === "") return false;
  if (isNumber(value)) return value !== 0 && !Number.isNaN(value);
  return true;
}

function equal(left: Value, right: Value): boolean {
  if (isText(left) && isText(right)) return left.toLowerCase() === right.toLowerCase();
  if (isScope(left) || isScope(right)) return left === right;
  return toNumber(left) === toNumber(right);
}

/** How the runner prints a value into a string, as in `${{ … }}` inside a step's `name` or `env`. */
export function text(value: Value): string {
  if (value === null) return "";
  if (isScope(value)) throw new Error("an object has no text form here");
  return String(value);
}

function call(name: string, args: Value[]): Value {
  const [first, second] = args;
  if (name === "startsWith" && args.length === 2 && first !== undefined && second !== undefined) {
    return text(first).toLowerCase().startsWith(text(second).toLowerCase());
  }
  throw new Error(`unsupported function ${name}`);
}

class Evaluation {
  private at = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly context: Scope,
  ) {}

  run(): Value {
    const value = this.or();
    if (this.at !== this.tokens.length) throw new Error(`unexpected ${this.tokens[this.at]?.text ?? "end"}`);
    return value;
  }

  private take(op: string): boolean {
    const token = this.tokens[this.at];
    if (token?.kind !== "op" || token.text !== op) return false;
    this.at += 1;
    return true;
  }

  private next(): Token {
    const token = this.tokens[this.at];
    if (token === undefined) throw new Error("the expression ends early");
    this.at += 1;
    return token;
  }

  private or(): Value {
    let left = this.and();
    while (this.take("||")) {
      const right = this.and();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  private and(): Value {
    let left = this.comparison();
    while (this.take("&&")) {
      const right = this.comparison();
      left = truthy(left) ? right : left;
    }
    return left;
  }

  private comparison(): Value {
    let left = this.unary();
    for (;;) {
      if (this.take("==")) left = equal(left, this.unary());
      else if (this.take("!=")) left = !equal(left, this.unary());
      else return left;
    }
  }

  private unary(): Value {
    return this.take("!") ? !truthy(this.unary()) : this.primary();
  }

  private primary(): Value {
    const token = this.next();
    if (token.kind === "string") return token.text;
    if (token.kind === "number") return Number(token.text);
    if (token.kind === "op") {
      if (token.text !== "(") throw new Error(`unexpected ${token.text}`);
      const value = this.or();
      if (!this.take(")")) throw new Error("a parenthesis is not closed");
      return value;
    }
    if (token.text === "true") return true;
    if (token.text === "false") return false;
    if (token.text === "null") return null;
    if (this.take("(")) {
      const args = [this.or()];
      while (this.take(",")) args.push(this.or());
      if (!this.take(")")) throw new Error(`${token.text}( is not closed`);
      return call(token.text, args);
    }
    let value: Value = this.context[token.text] ?? null;
    while (this.take(".")) {
      const property = this.next();
      if (property.kind !== "name") throw new Error(`unexpected .${property.text}`);
      value = isScope(value) ? (value[property.text] ?? null) : null;
    }
    return value;
  }
}

/** The value of one expression, with or without its `${{ }}` wrapper, as a job or step `if` holds it. */
export function evaluate(expression: string, context: Scope): Value {
  const bare = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(expression)?.[1] ?? expression;
  return new Evaluation(tokenize(bare), context).run();
}

/** Whether a job or step `if` passes. */
export function passes(condition: string, context: Scope): boolean {
  return truthy(evaluate(condition, context));
}

/** A string with every `${{ … }}` in it replaced as the runner does. */
export function interpolate(template: string, context: Scope): string {
  return template.replaceAll(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => text(evaluate(expression, context)));
}
