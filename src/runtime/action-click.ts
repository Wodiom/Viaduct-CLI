import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Manifest } from "../types.js";
import { backgroundScriptPaths } from "./background-files.js";
import { matchBalancedParen, matchesInCode, memberChainStart, walkCode } from "./js-source.js";

/**
 * What an extension's background does with its toolbar button, read from the staged
 * source. The manifest transform (does the button need a popup guessed for it?) and
 * the hotkey and click-bridge wiring both act on this one answer.
 */
export interface ActionClick {
  /**
   * True when the button is driven by an action.onClicked listener. False when a
   * background file sets a non-empty popup at runtime, wherever the listener is: Safari
   * honors setPopup, so such a button is popup-driven and nothing may stand in for it
   * (TWP sets popup/popup.html and its onClicked is a no-op by default).
   */
  codeDriven: boolean;
  /** The message the listener sends to the tab, as JSON, when that can be read off the source. */
  message: string | null;
  /** The page the background shows with chrome.sidePanel.open(), when it names one. */
  sidePanelPage: string | null;
}

/**
 * Reads every background file: the worker or scripts plus what they import, since the
 * entry is often a one-line loader (`import "./assets/background.js"`). `ownFiles` names
 * the files viaduct staged itself: a background page has the shim's tag in it by now,
 * and the shim mentions every one of these APIs.
 */
export function readActionClick(dir: string, manifest: Manifest, ownFiles: Array<string | undefined>): ActionClick {
  const sources: string[] = [];
  for (const rel of backgroundScriptPaths(dir, manifest)) {
    if (ownFiles.includes(basename(rel))) continue;
    try {
      sources.push(readFileSync(join(dir, rel), "utf-8"));
    } catch {
      // Missing → nothing to scan.
    }
  }
  const sidePanelPage = openedSidePanelPage(sources);
  if (sources.some(setsNonEmptyPopup)) return { codeDriven: false, message: null, sidePanelPage };
  const clicks = sources.map((src) => ({ src, ...clickRegistrations(src) }));
  return { codeDriven: clicks.some((c) => c.registered), message: clickMessage(clicks), sidePanelPage };
}

// True when a background source calls (browser|page)Action.setPopup with a non-empty
// popup string — i.e. the toolbar button opens a popup wired at runtime. An empty popup
// (`setPopup({popup:""})`) disables the popup and doesn't count. Loose regex to survive
// minification: `setPopup(` … `popup:` "<non-empty>" within the same call.
function setsNonEmptyPopup(src: string): boolean {
  return matchesInCode(src, /(?<![\w$])setPopup\s*\(\s*\{[^}]*\bpopup\s*:\s*(["'`])(?!\1)[^"'`]/g).length > 0;
}

// `chrome.sidePanel.setOptions({tabId, path: `sidepanel.html?tabId=${id}`})`
const SIDE_PANEL_PATH_RE = /(?<![\w$])sidePanel\s*\??\.\s*setOptions\s*\(\s*\{[^{}]*?\bpath\s*:\s*["'`]\/?([^"'`?#$]+)/g;

function openedSidePanelPage(sources: string[]): string | null {
  if (!sources.some((src) => matchesInCode(src, /(?<![\w$])sidePanel\s*\??\.\s*open\s*(?:\?\.\s*)?\(/g).length > 0)) return null;
  for (const src of sources) {
    const [m] = matchesInCode(src, SIDE_PANEL_PATH_RE);
    if (m) return m[1];
  }
  return null;
}

/** What an `onClicked` is read from. Several events share the name. */
type Receiver = "action" | "other" | "unknown";

function namedReceiver(name: string): Receiver {
  if (name === "action" || name === "browserAction" || name === "pageAction") return "action";
  if (name === "contextMenus" || name === "menus" || name === "notifications") return "other";
  return "unknown";
}

/** Classify an expression by the namespaces read in it: `b.action || b.browserAction`, `["action"]`. */
function receiverInText(text: string): Receiver {
  const kinds = new Set<Receiver>();
  for (const m of text.matchAll(/(?:\.\s*|\[\s*["'`])([A-Za-z]+)/g)) kinds.add(namedReceiver(m[1]));
  const action = kinds.has("action");
  return action === kinds.has("other") ? "unknown" : action ? "action" : "other";
}

const escapeName = (name: string) => name.replace(/\$/g, "\\$");

/** The expression starting at `at`, up to the end of its statement or declarator. */
function expressionAt(src: string, at: number): string {
  const text = src.slice(at, at + 300);
  let depth = 0;
  const end = walkCode(text, 0, (c) => {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") return --depth < 0;
    return c === ";" || (c === "," && depth === 0);
  });
  return end < 0 ? text : text.slice(0, end);
}

/**
 * What the variable or member `name` holds at `at`, judged by its last assignment
 * before that. Minifiers reuse one- and two-letter names in every function, so those
 * only count when the assignment is close by.
 */
function assignedReceiver(src: string, name: string, at: number): Receiver {
  const before = src.slice(name.length > 2 ? 0 : Math.max(0, at - 20_000), at);
  const n = escapeName(name);
  let last: RegExpExecArray | undefined;
  // `name = …`, or `{action: name}` taken apart.
  for (const m of before.matchAll(new RegExp(`(?<![\\w$])(?:${n}\\s*=(?![=>])|([A-Za-z]+)\\s*:\\s*${n}\\s*(?=[,}]))`, "g"))) {
    if (!m[1] || namedReceiver(m[1]) !== "unknown") last = m;
  }
  if (!last) return "unknown";
  return last[1] ? namedReceiver(last[1]) : receiverInText(expressionAt(before, last.index + last[0].length));
}

/** Index of the bracket that opens the one at `close`, looking back a few thousand characters. */
function openingBracket(src: string, close: number): number {
  const closer = src[close];
  const opener = closer === ")" ? "(" : "[";
  let depth = 0;
  for (let i = close; i >= 0 && i > close - 4000; i--) {
    if (src[i] === closer) depth++;
    else if (src[i] === opener && --depth === 0) return i;
  }
  return -1;
}

/** Classify the receiver of the member whose name starts at `at`. */
function receiverOf(src: string, at: number): Receiver {
  const before = src.slice(Math.max(0, at - 200), at).replace(/\s*\??\.\s*$/, "");
  const end = Math.max(0, at - 200) + before.length;
  const c = src[end - 1];
  if (c === ")" || c === "]") {
    const open = openingBracket(src, end - 1);
    if (open < 0) return "unknown";
    const text = src.slice(open, end);
    const kind = receiverInText(text);
    // `(a)` or `chrome[k]`: one name standing for the whole receiver.
    const name = kind === "unknown" ? /^[([]\s*([A-Za-z_$][\w$]*)\s*[)\]]$/.exec(text)?.[1] : undefined;
    return name ? assignedReceiver(src, name, open) : kind;
  }
  const name = /[\w$]+$/.exec(before)?.[0];
  if (!name) return "unknown";
  const kind = namedReceiver(name);
  return kind === "unknown" ? assignedReceiver(src, name, end - name.length) : kind;
}

/**
 * Does this file use the toolbar button at all? The tie-breaker for a listener on
 * something the scan can't trace (a parameter, a getter): `chrome.action`, a
 * `browserAction` in any spelling, an action method, `{action} = chrome`.
 */
function usesAction(src: string): boolean {
  return /\b(?:chrome|browser)\s*\??\.\s*action\b|\b(?:browserAction|pageAction)\b/.test(src) ||
    /\.\s*action\s*\??\.\s*(?:[sg]et(?:Badge|Icon|Title|Popup)|openPopup|enable|disable|isEnabled)/.test(src) ||
    /\baction\b[^{}=]*\}\s*=\s*(?:[\w$]+\.)*(?:chrome|browser)\b/.test(src);
}

interface ClickRegistrations {
  /** Is there a listener on the toolbar click? */
  registered: boolean;
  /** The "(" of each `…addListener(` that adds one. */
  opens: number[];
  /** True when a listener is added in a way that shows no `addListener(`, such as through a helper. */
  indirect: boolean;
}

const ON_CLICKED_RE = /(?<![\w$])onClicked(?![\w$])/g;
const MEMBER_AFTER_RE = /\s*\??\.\s*([\w$]+)\s*(?:\?\.\s*)?(\()?/y;
const PATTERN_AFTER_RE = /(?:\s*:\s*([\w$]+))?[^{}]*\}/y;
const ASSIGNED_FROM_RE = /\s*=(?![=>])\s*/y;

/**
 * Where a source listens for a toolbar click. The event is reached in many ways:
 *   chrome.action.onClicked.addListener(f)
 *   (chrome.action || chrome.browserAction).onClicked.addListener(f)
 *   (t=self.isServiceWorker?chrome.action:chrome.browserAction)||t.onClicked.addListener(f)   (Momentum)
 *   const ev = chrome.action.onClicked; ev.addListener(f)
 *   const {onClicked} = chrome.action; onClicked.addListener(f)
 * Other events share the name (contextMenus.onClicked, notifications.onClicked), so the
 * receiver is traced back to the namespace it came from. One that can't be traced
 * counts when it calls addListener in a file that uses the action. The search starts at
 * `onClicked` and looks back, which stays linear on a bundle with inlined data.
 */
function clickRegistrations(src: string): ClickRegistrations {
  const found: ClickRegistrations = { registered: false, opens: [], indirect: false };
  let uses: boolean | undefined;
  const addListenerCalls = (name: string, from: number) =>
    matchesInCode(src, new RegExp(`(?<![\\w$.])${escapeName(name)}\\s*\\??\\.\\s*addListener\\s*\\(`, "g"))
      .filter((m) => m.index > from)
      .map((m) => m.index + m[0].length - 1);
  const addAlias = (name: string | undefined, from: number) => {
    const opens = name ? addListenerCalls(name, from) : [];
    found.registered = true;
    if (opens.length > 0) found.opens.push(...opens);
    else found.indirect = true;
  };

  for (const { index: at } of matchesInCode(src, ON_CLICKED_RE)) {
    const end = at + "onClicked".length;
    const before = src.slice(Math.max(0, at - 200), at).trimEnd();
    if (before.endsWith(".")) {
      const kind = receiverOf(src, at);
      if (kind === "other") continue;
      MEMBER_AFTER_RE.lastIndex = end;
      const member = MEMBER_AFTER_RE.exec(src);
      if (member) {
        if (member[1] !== "addListener" || !member[2]) continue; // removeListener, hasListener, a feature test
        if (kind === "unknown" && !(uses ??= usesAction(src))) continue;
        found.registered = true;
        found.opens.push(MEMBER_AFTER_RE.lastIndex - 1);
        continue;
      }
      // The event itself, not a listener on it. `props.onClicked()` and
      // `x.onClicked = f` are some object's own member.
      if (kind !== "action" || /^\s*(?:\(|=(?!=))/.test(src.slice(end, end + 20))) continue;
      const start = memberChainStart(src, at);
      addAlias(start === null ? undefined : /([\w$]+)\s*=\s*$/.exec(src.slice(Math.max(0, start - 100), start))?.[1], end);
    } else if (/[{,]$/.test(before)) {
      // `{onClicked} = chrome.action`, `{action: {onClicked: ev}} = chrome`
      PATTERN_AFTER_RE.lastIndex = end;
      const pattern = PATTERN_AFTER_RE.exec(src);
      if (!pattern) continue;
      const outer = /([\w$]+)\s*:\s*\{[^{}]*$/.exec(before)?.[1];
      let kind = outer ? namedReceiver(outer) : "unknown";
      ASSIGNED_FROM_RE.lastIndex = PATTERN_AFTER_RE.lastIndex;
      if (!outer && ASSIGNED_FROM_RE.test(src)) {
        const from = expressionAt(src, ASSIGNED_FROM_RE.lastIndex).trim();
        kind = /^[\w$]+$/.test(from) ? assignedReceiver(src, from, at) : receiverInText(from);
      }
      if (kind === "action") addAlias(pattern[1] ?? "onClicked", end);
    }
  }
  return found;
}

/**
 * Read a JS value at `src[at]` that is a literal all the way down: strings, numbers,
 * booleans, null, and objects/arrays of the same (terser's `!0`/`!1` included).
 * Returns the value and the index just past it, or null on anything else: an
 * identifier, a member access, a call, a template with substitutions, a spread, a
 * shorthand or computed key. Each of those reads a variable of the code it came from.
 */
function readLiteral(src: string, at: number): { value: unknown; end: number } | null {
  let i = at;
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const str = (): string | null => {
    const q = src[i];
    let out = "";
    for (i++; i < src.length; i++) {
      const c = src[i];
      if (c === q) { i++; return out; }
      if (q === "`" && c === "$" && src[i + 1] === "{") return null;
      if (c !== "\\") { out += c; continue; }
      const e = src[++i];
      if (e === "\n") continue;
      if (e === "x" || e === "u") {
        const hex = e === "x" ? src.slice(i + 1, i + 3) : src[i + 1] === "{" ? src.slice(i + 2, src.indexOf("}", i)) : src.slice(i + 1, i + 5);
        if (!/^[0-9a-f]+$/i.test(hex)) return null;
        out += String.fromCodePoint(parseInt(hex, 16));
        i += e === "u" && src[i + 1] === "{" ? hex.length + 2 : hex.length;
        continue;
      }
      out += ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" } as Record<string, string>)[e] ?? e;
    }
    return null;
  };
  const value = (): { v: unknown } | null => {
    ws();
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") { const s = str(); return s === null ? null : { v: s }; }
    if (c === "{") {
      const obj: Record<string, unknown> = Object.create(null);
      i++;
      for (;;) {
        ws();
        if (src[i] === "}") { i++; return { v: obj }; }
        let key: string | null;
        if (src[i] === '"' || src[i] === "'") key = str();
        else {
          const m = /^(?:[A-Za-z_$][\w$]*|\d+)/.exec(src.slice(i, i + 256));
          key = m ? m[0] : null;
          if (m) i += m[0].length;
        }
        if (key === null) return null;
        ws();
        if (src[i] !== ":") return null;
        i++;
        const v = value();
        if (!v) return null;
        obj[key] = v.v;
        ws();
        if (src[i] === ",") i++;
        else if (src[i] !== "}") return null;
      }
    }
    if (c === "[") {
      const arr: unknown[] = [];
      i++;
      for (;;) {
        ws();
        if (src[i] === "]") { i++; return { v: arr }; }
        const v = value();
        if (!v) return null;
        arr.push(v.v);
        ws();
        if (src[i] === ",") i++;
        else if (src[i] !== "]") return null;
      }
    }
    const m = /^(?:!0|!1|true\b|false\b|null\b|-?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?![\w$.]))/.exec(src.slice(i, i + 64));
    if (!m) return null;
    i += m[0].length;
    const t = m[0];
    if (t === "!0" || t === "true") return { v: true };
    if (t === "!1" || t === "false") return { v: false };
    if (t === "null") return { v: null };
    return { v: t.startsWith("-") ? -Number(t.slice(1)) : Number(t) };
  };
  const v = value();
  return v ? { value: v.v, end: i } : null;
}

/**
 * Extract the message the background's action.onClicked handler sends to the tab via
 * tabs.sendMessage. That message (e.g. {type:"TOGGLE_SHELL"}) is what actually toggles
 * the in-page UI, so an in-page hotkey can replay it to the content-script listeners the
 * shim captured — no toolbar, no popover. Returns the message as JSON source, or null
 * when it can't be determined statically: no sendMessage inside the handler, or a
 * message that reads anything of the handler's own scope (`{type:o.TOGGLE}`,
 * `{tabId:e.id}`, the norm in minified code). Pasted into the hotkey script, such a
 * message throws a ReferenceError the listener loop swallows, and the hotkey is dead;
 * null lets the click bridge replay the real listener instead.
 */
function clickMessage(clicks: Array<ClickRegistrations & { src: string }>): string | null {
  for (const { src, opens } of clicks) {
    // The handler is the argument list of the first action.onClicked.addListener call.
    const open = opens[0];
    if (open === undefined) continue;
    const close = matchBalancedParen(src, open);
    if (close < 0) continue;
    const handler = src.slice(open, close);
    // tabs.sendMessage(tabId, message): runtime.sendMessage goes to the extension's own
    // pages, never the tab's content scripts.
    const call = /(?<!runtime\s*\.\s*)\bsendMessage\s*\(/.exec(handler);
    if (!call) continue;
    const callOpen = call.index + call[0].length - 1;
    // Skip the first argument (the tab id) to its top-level comma.
    let depth = 0;
    const comma = walkCode(handler, callOpen, (c) => {
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") return --depth === 0;
      return c === "," && depth === 1;
    });
    if (comma < 0 || handler[comma] !== ",") continue;
    const lit = readLiteral(handler, comma + 1);
    if (!lit || typeof lit.value !== "object" || lit.value === null || Array.isArray(lit.value)) continue;
    // The literal must be the whole argument, not the start of `{…}.x` or `{…}||y`.
    const after = /^\s*([,)])/.exec(handler.slice(lit.end));
    if (!after) continue;
    return JSON.stringify(lit.value);
  }
  return null;
}

