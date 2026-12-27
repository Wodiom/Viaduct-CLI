/**
 * A small JavaScript lexer: enough to tell code from strings, templates, comments
 * and regexes in a bundle, without parsing it. Imports nothing, so any stage of the
 * pipeline can use it.
 */

/**
 * Lexing walk every search and bracket count in this codebase shares, so no two can
 * disagree about what is code. Invokes onCode(c, i) for every character outside
 * string/template/comment/regex content, and onComment(from, to) for every comment.
 * Template literals get full
 * `${…}` handling: interpolations re-enter code mode, nested templates included —
 * the old "skip to the next backtick" approach turned everything after an inner
 * template into mislexed noise (MetaMask's 1MB chunk 6078 nests templates two
 * deep and was wrongly rejected by the chunk collector because of it).
 * Returns the index where onCode returned true, else -1 (end of input reached,
 * or an unterminated construct).
 *
 * A bundle is walked from its first character, so one misread quote would hide
 * everything after it. Hence the care with `/` after `)` and `++`, and a string that
 * hits a raw newline (not legal JavaScript) ends there instead of running on.
 */
export function walkCode(
  src: string,
  start: number,
  onCode: (c: string, i: number) => boolean,
  onComment?: (from: number, to: number) => void,
): number {
  // Context stack: "T" = inside template-literal text; a number = inside a `${}`
  // interpolation, holding its open-brace count so the matching "}" hands control
  // back to the surrounding template text instead of being reported as code.
  const stack: Array<"T" | number> = [];
  // Open parens: is each the head of an if/while/for/with? A `/` after such a head's
  // ")" starts a regex; after any other ")" it divides.
  const heads: boolean[] = [];
  let headClosed = false;
  // The last significant character: its index, or VALUE after a string, template or
  // regex literal, or NONE at the start.
  let prev = NONE;
  // Where the word ending at `prev` starts, and whether a "." makes it a member name:
  // `o.return / 2` divides (property `return`), `return /2/` doesn't.
  let word = 0;
  let member = false;
  const keywordIn = (set: Set<string>) =>
    prev >= 0 && prev - word < 10 && !member && isWordChar(src[prev]) && set.has(src.slice(word, prev + 1));
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    const top = stack.length ? stack[stack.length - 1] : undefined;
    if (top === "T") {
      if (c === "\\") i++;
      else if (c === "`") { stack.pop(); prev = VALUE; }
      else if (c === "$" && src[i + 1] === "{") { stack.push(0); i++; prev = NONE; }
      continue;
    }
    if (c === "`") { stack.push("T"); continue; }
    if (typeof top === "number") {
      if (c === "}") {
        if (top === 0) { stack.pop(); continue; } // closes the ${ — resume template text
        stack[stack.length - 1] = top - 1;
      } else if (c === "{") {
        stack[stack.length - 1] = top + 1;
      }
    }
    if (c === '"' || c === "'") {
      i = stringEnd(src, i);
      prev = VALUE;
      continue;
    }
    if (c === "/") {
      // `//` and `/*` are always comments: a regex literal's first body char can never
      // be `/` or `*` (RegularExpressionFirstChar excludes both — even /[/*]/ starts
      // with `[`), regardless of expression position.
      const next = src[i + 1];
      if (next === "/" || next === "*") {
        const at = next === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2);
        const end = at < 0 ? src.length : next === "/" ? at : at + 2;
        onComment?.(i, end);
        if (at < 0) return -1;
        i = end - 1;
        continue;
      }
      if (startsRegex(src, prev, headClosed) || keywordIn(REGEX_PRECEDING_KEYWORDS)) {
        const end = regexEnd(src, i);
        // Not closed on its line: it was a division after all.
        if (end >= 0) { i = end; prev = VALUE; continue; }
      }
    } else if (c === "(") {
      heads.push(keywordIn(HEAD_KEYWORDS));
    } else if (c === ")") {
      headClosed = heads.pop() ?? false;
    }
    if (onCode(c, i)) return i;
    if (c === " " || c === "\n" || c === "\t" || c === "\r") continue;
    if (isWordChar(c) && (prev !== i - 1 || !isWordChar(src[prev]))) {
      word = i;
      member = prev >= 0 && src[prev] === "." && src[prev - 1] !== ".";
    }
    prev = i;
  }
  return -1;
}

const NONE = -1;
const VALUE = -2;

/** Index of a string literal's closing quote, or of the last character before the raw newline that cuts it off. */
function stringEnd(src: string, open: number): number {
  const quote = src[open];
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i];
    if (c === quote) return i;
    if (c === "\\") {
      i++;
      if (src[i] === "\r" && src[i + 1] === "\n") i++;
    } else if (c === "\n") return i - 1;
  }
  return src.length;
}

/**
 * Given the index of an opening "(" in `src`, return the index just PAST its
 * matching ")", honoring nested parens and skipping string/template/comment/regex
 * content (see walkCode). Returns -1 if no balanced close is found. A ")" inside
 * a template interpolation still counts — interpolations are code.
 */
export function matchBalancedParen(src: string, open: number): number {
  let depth = 0;
  const at = walkCode(src, open, (c) => {
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return true;
    }
    return false;
  });
  return at < 0 ? -1 : at + 1;
}

// Keywords a regex literal can directly follow (`return/,/.test(x)` is how terser
// emits it). An identifier ending just before the `/` that ISN'T one of these means
// division (`n / 2`). `of` isn't listed: minifiers use it as a variable name (`tf=of/2`).
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "new", "delete", "void", "throw",
  "case", "do", "else", "yield", "await",
]);
const HEAD_KEYWORDS = new Set(["if", "while", "for", "with"]);

/** Is this character part of an ASCII identifier? */
export function isWordChar(c: string | undefined): boolean {
  if (c === undefined) return false;
  const n = c.charCodeAt(0);
  return (n >= 97 && n <= 122) || (n >= 65 && n <= 90) || (n >= 48 && n <= 57) || n === 95 || n === 36;
}

/**
 * Does the significant character before a `/` make it open a regex literal? Operators,
 * openers and commas can't end a value, so a regex follows, except that `++` and `--`
 * do end one (`i++/2`; before a regex they are a syntax error). `...` is an operator.
 */
function startsRegex(src: string, prev: number, headClosed: boolean): boolean {
  if (prev === NONE) return true;
  if (prev === VALUE) return false;
  const c = src[prev];
  if (c === ")") return headClosed;
  if (c === "+" || c === "-") return src[prev - 1] !== c;
  if (c === ".") return src[prev - 1] === ".";
  return "(,=:[!&|?{};*%^~<>".includes(c);
}

/**
 * Index of the last character (flags included) of the regex literal opening at `start`, honoring `\`
 * escapes and `[...]` character classes (where `/` is not a delimiter), or -1 when it
 * doesn't close on its line.
 */
function regexEnd(src: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") i++;
    else if (ch === "\n") return -1;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      while (isWordChar(src[i + 1])) i++;
      return i;
    }
  }
  return -1;
}

/** A name a script declares in the global scope. */
export interface GlobalDeclaration {
  /** "" for a destructuring pattern, whose names aren't read. */
  name: string;
  at: number;
  /** "let" stands for every block-scoped one. The others exist before the first statement runs. */
  kind: "var" | "let" | "function";
}

/**
 * When the code at a position runs. "statement": it starts a statement at the script's top
 * level. "load": it runs once, unconditionally, as the script loads, e.g. inside the
 * `(() => { … })()` a bundler wraps everything in. null: neither can be told.
 */
export type Place = "statement" | "load" | null;

interface Frame {
  kind: "root" | "function" | "block" | "try" | "controlled" | "object" | "group" | "head" | "call" | "index";
  parent: Frame | null;
  at: number;
  /** Index just past the closing bracket. */
  end: number;
  /** Is the frame's own place in its parent one that may be skipped? */
  guarded: boolean;
  /** For a function: where its expression starts, or -1 when calling it doesn't simply run it. */
  entry: number;
  /** Start of the current statement (of the content, in a parenthesis), -1 before its first character. */
  stmt: number;
  /** The current statement is the body of an if, a loop or the like. */
  controlled: boolean;
  /** What follows may be skipped: the right side of `&&`, `||`, `??`, `?:` or a bare `=>`. */
  conditional: boolean;
  /** The current statement is a declaration of globals: "var", or "let" for the block-scoped ones. */
  declares: "" | "var" | "let";
}

const CONTROL_RE = /(?:if|for|while|else|do|with|switch|catch)(?![\w$])/y;
const HEAD_WORD_RE = /(?<![\w$.])(?:if|for|while|with|switch|catch|await)$/;
const OPERATOR_WORD_RE = /(?<![\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await|async|function|class|extends|const|let|var|static|get|set)$/;
const CONTINUES_RE = /(?:in|instanceof|of)(?![\w$])/y;
const DECLARATION_RE = /(?:(var)|(let|const|class)|(?:async\s+)?(function)\s*\*?)(?=[\s[{])\s*([A-Za-z_$][\w$]*)?/y;
const NEXT_DECLARATOR_RE = /,\s*([A-Za-z_$][\w$]*)\s*(?=[=,;\n]|$)/y;
const FUNCTION_BEFORE_RE = /(?<![\w$.])(async\s+)?function\s*(\*?)\s*[\w$]*\s*$/;
const STATEMENT_KEYWORD_RE = /(?:(?:async\s+)?function|class)(?![\w$])/y;

function matchesAt(re: RegExp, src: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(src);
}

/**
 * The names a script declares globally, and when the code at each of `positions` runs.
 * Reads brackets and statement starts, not a syntax tree, so it answers null for a place
 * it can't be sure of, and for the whole script when the brackets don't add up.
 */
export function outline(src: string, positions: number[] = []): { globals: GlobalDeclaration[]; places: Place[] } | null {
  const frame = (kind: Frame["kind"], parent: Frame | null, at: number, entry = -1): Frame => ({
    kind, parent, at, end: -1, guarded: parent !== null && (parent.controlled || parent.conditional), entry,
    stmt: -1, controlled: false, conditional: false, declares: "",
  });
  const globals: GlobalDeclaration[] = [];
  const asked = new Map(positions.map((p, i) => [p, i]));
  const found: Array<{ i: number; top: Frame; starts: boolean }> = [];
  let top = frame("root", null, -1);
  let functions = 0;
  let closed: Frame | null = null; // the bracket pair that closed last
  let prev = -1;
  let balanced = true;
  const wordEndsAt = (at: number) => src.slice(Math.max(0, at - 12), at + 1);
  const newStatement = () => {
    top.stmt = -1;
    top.controlled = top.conditional = false;
    top.declares = "";
  };
  // Can the character at `prev` end a value, so that what follows isn't its operand?
  const valueBefore = () => {
    const c = src[prev];
    if (c === ")") return closed?.kind !== "head";
    return c === "]" || c === "}" || (isWordChar(c) && !OPERATOR_WORD_RE.test(wordEndsAt(prev)));
  };
  walkCode(src, 0, (c, i) => {
    if (c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\uFEFF") return false;
    const wordStart = isWordChar(c) && !(prev === i - 1 && isWordChar(src[prev]));
    // A line that starts with a name after a finished value: the semicolon was left out.
    if (wordStart && top.stmt >= 0 && prev < i - 1) {
      const gap = src.slice(prev + 1, i);
      if (gap.includes("\n") && (valueBefore() || stripComments(gap).trim() !== "") && !matchesAt(CONTINUES_RE, src, i)) newStatement();
    }
    if (top.stmt < 0 && c !== ";" && c !== "}") {
      top.stmt = i;
      top.controlled = matchesAt(CONTROL_RE, src, i) !== null;
    }
    // `=> x`: a body without braces.
    if (c !== "{" && src[prev] === ">" && src[prev - 1] === "=") top.conditional = true;
    const at = asked.get(i);
    if (at !== undefined && !top.controlled && !top.conditional) found.push({ i: at, top, starts: top.stmt === i });
    if (wordStart && functions === 0 && src[prev] !== ".") {
      const m = matchesAt(DECLARATION_RE, src, i);
      // A function that opens a parenthesis or sits in an object is an expression.
      if (m && (m[1] || (m[2] ? top.kind === "root" : top.stmt === i && /^(?:root|block|try|controlled)$/.test(top.kind)))) {
        globals.push({ name: m[4] ?? "", at: i, kind: m[1] ? "var" : m[2] ? "let" : "function" });
        if (!m[3] && !src.startsWith("class", i)) top.declares = m[1] ? "var" : "let";
      }
    }
    if (c === "(") {
      const kind = HEAD_WORD_RE.test(wordEndsAt(prev)) ? "head" : top.stmt !== i && prev >= 0 && valueBefore() ? "call" : "group";
      top = frame(kind, top, i);
    } else if (c === "[") {
      top = frame("index", top, i);
    } else if (c === "{") {
      let kind: Frame["kind"] = "object";
      let entry = -1;
      if (src[prev] === ">" && src[prev - 1] === "=") {
        kind = "function";
        let from = prev - 1;
        while (from > 0 && /\s/.test(src[from - 1])) from--;
        if (src[from - 1] === ")" && closed) from = closed.at;
        else while (isWordChar(src[from - 1])) from--;
        if (!/(?<![\w$.])async\s*$/.test(src.slice(Math.max(0, from - 12), from))) entry = from;
      } else if (src[prev] === ")" && closed) {
        kind = closed.kind === "head" ? "controlled" : "function";
        const from = Math.max(0, closed.at - 200);
        const m = kind === "function" ? FUNCTION_BEFORE_RE.exec(src.slice(from, closed.at)) : null;
        if (m && !m[1] && !m[2]) entry = from + m.index;
      } else if (/(?<![\w$.])try$/.test(wordEndsAt(prev))) {
        kind = "try";
      } else if (/(?<![\w$.])(?:else|do|finally|catch)$/.test(wordEndsAt(prev))) {
        kind = "controlled";
      } else if (top.stmt === i) {
        kind = "block";
      }
      top = frame(kind, top, i, entry);
      if (kind === "function") functions++;
    } else if (c === ")" || c === "]" || c === "}") {
      if (!top.parent || src[top.at] !== (c === ")" ? "(" : c === "]" ? "[" : "{")) { balanced = false; return true; }
      top.end = i + 1;
      closed = top;
      top = top.parent;
      if (closed.kind === "function") functions--;
      const declaration = closed.kind === "function" || closed.kind === "object" ? matchesAt(STATEMENT_KEYWORD_RE, src, top.stmt) !== null : c === "}";
      if (c === "}" && declaration) newStatement();
    } else if (c === ";") {
      newStatement();
    } else if (c === ",") {
      top.conditional = false;
      const m = top.declares ? matchesAt(NEXT_DECLARATOR_RE, src, i) : null;
      if (m) globals.push({ name: m[1], at: i, kind: top.declares === "var" ? "var" : "let" });
    } else if ((c === "&" || c === "|" || c === "?") && (src[i + 1] === c || (c === "?" && src[i + 1] !== "." && src[prev] !== "?"))) {
      top.conditional = true;
    }
    prev = i;
    return false;
  });
  if (!balanced || top.parent) return null;

  const places: Place[] = positions.map(() => null);
  for (const { i, top: inner, starts } of found) {
    if (inner.kind === "root") {
      places[i] = starts ? "statement" : "load";
      continue;
    }
    let f: Frame | null = inner;
    while (f && f.kind !== "root") {
      if (f.guarded) break;
      if (f.kind === "function") {
        if (f.entry < 0) break;
        const wrapper: Frame = f.parent!;
        const arrow = !src.startsWith("function", f.entry);
        const called = arrow ? /^\s*\)\s*(?:\.\s*call\s*)?\(/ : /^\s*\)?\s*(?:\.\s*call\s*)?\(/;
        if (!called.test(src.slice(f.end, f.end + 80))) break;
        if (wrapper.kind === "group") {
          if (wrapper.guarded || src.slice(wrapper.at + 1, f.entry).trim() !== "") break;
          f = wrapper.parent;
          continue;
        }
        if (arrow || !/(?:[!~+=-]|(?<![\w$.])void)\s*$/.test(src.slice(Math.max(0, f.entry - 12), f.entry))) break;
      } else if (f.kind !== "block" && f.kind !== "try") {
        break;
      }
      f = f.parent;
    }
    if (f?.kind === "root") places[i] = "load";
  }
  return { globals, places };
}

/** `src` with every comment replaced by a space; strings, templates and regexes keep theirs. */
export function stripComments(src: string): string {
  let out = "";
  let last = 0;
  walkCode(src, 0, () => false, (from, to) => {
    out += src.slice(last, from) + " ";
    last = to;
  });
  return last === 0 ? src : out + src.slice(last);
}

/**
 * The matches of a global regex that start in code, not in a comment, string,
 * template text or regex literal. The regex does the searching, so write it to start
 * at the distinctive word and look backwards from there: a pattern that opens with a
 * run of identifier characters is retried at every offset of an inlined base64 blob.
 */
export function matchesInCode(src: string, re: RegExp): RegExpExecArray[] {
  const hits = [...src.matchAll(re)];
  const inCode: RegExpExecArray[] = [];
  let next = 0;
  if (hits.length > 0) {
    walkCode(src, 0, (_c, i) => {
      while (next < hits.length && hits[next].index < i) next++;
      if (hits[next]?.index === i) inCode.push(hits[next++]);
      return next >= hits.length;
    });
  }
  return inCode;
}

/**
 * Start of the member chain (`a.b?.c[0].`) whose last name starts at `at`: `at` itself
 * for a bare name, or null when what precedes the dot isn't a plain chain.
 */
export function memberChainStart(src: string, at: number): number | null {
  const skipSpace = (i: number) => { while (i > 0 && /\s/.test(src[i - 1])) i--; return i; };
  let start = at;
  for (;;) {
    let i = skipSpace(start);
    if (src[i - 1] !== ".") return start;
    i--;
    if (src[i - 1] === "?") i--;
    i = skipSpace(i);
    while (src[i - 1] === "]") i = skipSpace(Math.max(0, src.lastIndexOf("[", i - 1)));
    const end = i;
    while (isWordChar(src[i - 1])) i--;
    if (i === end) return null;
    start = i;
  }
}
