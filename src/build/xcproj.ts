import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Xcode 27's safari-web-extension-packager writes `project.xcproj`, a JSON document
 * with trailing commas, in place of the `project.pbxproj` plist every earlier Xcode
 * emitted. Each target carries a `"build-settings": { ... }` object whose values are
 * strings or string arrays, so the settings a conversion needs to change can be edited
 * as text, line by line, which keeps Xcode's own formatting and the trailing commas
 * JSON.parse would choke on. Every patcher in packager.ts and appicon.ts reads the
 * project through here and handles whichever file it finds.
 */

export type ProjectFile = { path: string; format: "pbxproj" | "xcproj"; content: string };

export function readProjectFile(xcodeproj: string): ProjectFile | null {
  const pbxproj = join(xcodeproj, "project.pbxproj");
  if (existsSync(pbxproj)) return { path: pbxproj, format: "pbxproj", content: readFileSync(pbxproj, "utf-8") };
  const xcproj = join(xcodeproj, "project.xcproj");
  if (existsSync(xcproj)) return { path: xcproj, format: "xcproj", content: readFileSync(xcproj, "utf-8") };
  return null;
}

export function writeProjectFile(file: ProjectFile, content: string): void {
  if (content !== file.content) writeFileSync(file.path, content, "utf-8");
}

/** One target's settings block: the text between the braces, and where it sits.
 *  `productType` is the owning target's "product-type" ("application",
 *  "app-extension", …); undefined for the project-wide block. */
export type SettingsBlock = { start: number; end: number; body: string; productType?: string };

// A build-settings object holds strings and string arrays only, never a nested
// object, so the first `}` after the opener closes it.
const BLOCK_RE = /"build-settings": \{/g;

export function settingsBlocks(content: string): SettingsBlock[] {
  const types = productTypes(content);
  const blocks: SettingsBlock[] = [];
  for (const m of content.matchAll(BLOCK_RE)) {
    const start = m.index! + m[0].length;
    const end = content.indexOf("}", start);
    if (end < 0) break;
    blocks.push({ start, end, body: content.slice(start, end), productType: types.get(start) });
  }
  return blocks;
}

/**
 * The "product-type" of the object that owns each "build-settings" block, keyed by
 * the offset just past the block's `{`. A target lists its product type beside its
 * settings; the project's own settings sit in an object without one and are left out.
 * Walks the document once, tracking strings so braces inside paths don't count.
 */
function productTypes(content: string): Map<number, string> {
  const out = new Map<number, string>();
  const frames: { type?: string; blocks: number[] }[] = [];
  let key: string | null = null;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c === '"') {
      let j = i + 1;
      while (j < content.length && content[j] !== '"') j += content[j] === "\\" ? 2 : 1;
      const str = content.slice(i + 1, j);
      i = j;
      let k = j + 1;
      while (k < content.length && /\s/.test(content[k])) k++;
      if (content[k] === ":") {
        key = str;
      } else {
        if (key === "product-type" && frames.length > 0) frames[frames.length - 1].type = str;
        key = null;
      }
    } else if (c === "{") {
      if (key === "build-settings" && frames.length > 0) frames[frames.length - 1].blocks.push(i + 1);
      frames.push({ blocks: [] });
      key = null;
    } else if (c === "}") {
      const f = frames.pop();
      if (f?.type) for (const b of f.blocks) out.set(b, f.type);
      key = null;
    } else if (c === "[") {
      key = null;
    }
  }
  return out;
}

/** Value of a string setting in one block, or null. */
export function getSetting(body: string, key: string): string | null {
  const m = new RegExp(`"${key}": "((?:[^"\\\\]|\\\\.)*)"`).exec(body);
  return m ? m[1] : null;
}

/** Set a string setting in one block: replaces it in place or inserts it after `after`
 *  (or at the top of the block when that key is absent). Returns the new body. */
export function setSetting(body: string, key: string, value: string, after?: string): string {
  const re = new RegExp(`("${key}": )"(?:[^"\\\\]|\\\\.)*"`);
  if (re.test(body)) return body.replace(re, `$1"${value}"`);
  const indent = /\n([ \t]*)"/.exec(body)?.[1] ?? "        ";
  const line = `\n${indent}"${key}": "${value}",`;
  if (after) {
    const anchor = new RegExp(`\n[ \\t]*"${after}": (?:"(?:[^"\\\\]|\\\\.)*"|\\[[^\\]]*\\]),`);
    const m = anchor.exec(body);
    if (m) return body.slice(0, m.index + m[0].length) + line + body.slice(m.index + m[0].length);
  }
  return line + body;
}

/** Rewrite every target's settings through `edit`, which gets the block body (and the
 *  block) and returns the replacement; blocks are patched back to front so offsets stay valid. */
export function editSettingsBlocks(content: string, edit: (body: string, block: SettingsBlock) => string): string {
  const blocks = settingsBlocks(content);
  let out = content;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    const next = edit(b.body, b);
    if (next !== b.body) out = out.slice(0, b.start) + next + out.slice(b.end);
  }
  return out;
}

/**
 * True for the appex target's settings. Decided by the target's product type, not by
 * a ".Extension" id suffix: the packager names the app target `<id prefix>.<app name>`,
 * so an app called "Extension" (the name a symbol-only extension name falls back to)
 * carries that suffix too. Without a product type, only the exact appex id counts.
 */
export function isExtensionBlock(block: SettingsBlock, bundleId: string): boolean {
  if (block.productType) return block.productType === "app-extension";
  return getSetting(block.body, "PRODUCT_BUNDLE_IDENTIFIER") === `${bundleId}.Extension`;
}
