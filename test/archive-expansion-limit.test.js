import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { extractExtension } from "../dist/input/extract.js";

// Regression: the download cap bounds the archive, not what it expands to. A ~500 KB
// zip of zeros extracted to 512 MB, so a 100 MB archive from an arbitrary URL could
// write ~100 GB to the scratch dir (and again when staged). Extraction now reads the
// central directory first and refuses an archive that declares more than 2 GB.

/** One stored, empty entry whose central-directory record declares `size` bytes. */
function zipDeclaring(size, { zip64 = false } = {}) {
  const name = Buffer.from("manifest.json");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(name.length, 26);
  const extra = zip64 ? Buffer.alloc(12) : Buffer.alloc(0);
  if (zip64) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(size), 4);
  }
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(zip64 ? 45 : 20, 4);
  cd.writeUInt16LE(zip64 ? 45 : 20, 6);
  cd.writeUInt32LE(zip64 ? 0xffffffff : size, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(extra.length, 30);
  const cdBytes = Buffer.concat([cd, name, extra]);
  const cdOffset = local.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdBytes.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, name, cdBytes, eocd]);
}

function withScratch(fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-bomb-"));
  try {
    const scratch = join(dir, "scratch");
    mkdirSync(scratch);
    fn(dir, scratch);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const extracted = (scratch) => (existsSync(join(scratch, "extension")) ? readdirSync(join(scratch, "extension")) : []);

test("a zip that declares more than 2 GB is refused before extraction", () => {
  withScratch((dir, scratch) => {
    const zip = join(dir, "bomb.zip");
    writeFileSync(zip, zipDeclaring(3_000_000_000));
    assert.throws(() => extractExtension(zip, scratch), /Refusing archive: it expands to 2\.8 GB, over the 2\.0 GB limit/);
    assert.deepEqual(extracted(scratch), []);
  });
});

test("zip64 sizes count toward the limit", () => {
  withScratch((dir, scratch) => {
    const zip = join(dir, "bomb64.zip");
    writeFileSync(zip, zipDeclaring(6 * 1024 ** 3, { zip64: true }));
    assert.throws(() => extractExtension(zip, scratch), /Refusing archive: it expands to 6\.0 GB/);
  });
});

test("a CRX whose payload declares more than 2 GB is refused", () => {
  withScratch((dir, scratch) => {
    const header = Buffer.alloc(12);
    header.write("Cr24", 0, "ascii");
    header.writeUInt32LE(3, 4);
    const crx = join(dir, "bomb.crx");
    writeFileSync(crx, Buffer.concat([header, zipDeclaring(3_000_000_000)]));
    assert.throws(() => extractExtension(crx, scratch), /Refusing archive: it expands to/);
    assert.deepEqual(extracted(scratch), []);
  });
});

test("an ordinary zip still extracts", () => {
  withScratch((dir, scratch) => {
    const src = join(dir, "src");
    mkdirSync(src);
    writeFileSync(join(src, "manifest.json"), '{"manifest_version":3,"name":"Z","version":"1"}');
    writeFileSync(join(src, "bg.js"), "x".repeat(100_000));
    const zip = join(dir, "ok.zip");
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: src });
    const root = extractExtension(zip, scratch);
    assert.equal(readFileSync(join(root, "bg.js"), "utf-8").length, 100_000);
  });
});
