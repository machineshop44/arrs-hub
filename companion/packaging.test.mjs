import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(fs.readFileSync(path.join(root, "electron-builder-companion.json"), "utf8"));

function packaged(rel) {
  return config.files.some((f) =>
    f.endsWith("/**/*") ? rel.startsWith(f.slice(0, -4)) : f === rel,
  );
}

it("Companion packages every local module it imports", () => {
  const queue = [];
  for (const dir of ["companion", "desktop-companion"]) {
    for (const name of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      const rel = path.posix.join(dir, String(name).replaceAll("\\", "/"));
      if (/\.(mjs|cjs|js)$/.test(rel) && !rel.endsWith(".test.mjs")) queue.push(rel);
    }
  }
  const seen = new Set();
  while (queue.length) {
    const rel = queue.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\(\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const dep = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      assert.ok(packaged(dep), `${rel} imports ${dep}, which electron-builder-companion.json does not include`);
      if (/\.(mjs|cjs|js)$/.test(dep)) queue.push(dep);
    }
  }
});
