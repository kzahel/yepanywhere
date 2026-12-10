// @vitest-environment node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function parseHeadersBlocks(content: string): Map<string, string[]> {
  const blocks = new Map<string, string[]>();
  let currentPath: string | null = null;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/u.test(line)) {
      currentPath = line.trim();
      if (!blocks.has(currentPath)) blocks.set(currentPath, []);
      continue;
    }
    if (!currentPath) {
      throw new Error(`Header rule without path: ${line}`);
    }
    blocks.get(currentPath)?.push(line.trim());
  }
  return blocks;
}

describe("hosted remote asset headers", () => {
  it("keeps generated assets immutable, 404 pages uncached, and entry resources revalidated", async () => {
    const headers = await readFile(resolve("public/_headers"), "utf8");
    const blocks = parseHeadersBlocks(headers);

    expect(blocks.get("/assets/*")).toEqual([
      "Cache-Control: public, max-age=31536000, immutable",
    ]);
    for (const uncachedNotFoundPath of ["/assets/404.html", "/assets/404"]) {
      expect(blocks.get(uncachedNotFoundPath)).toEqual([
        "! Cache-Control",
        "Cache-Control: no-store",
      ]);
    }
    for (const mutablePath of [
      "/index.html",
      "/remote.html",
      "/sw.js",
      "/manifest.json",
      "/asset-generation.json",
    ]) {
      expect(blocks.get(mutablePath)).toEqual([
        "Cache-Control: public, max-age=0, must-revalidate",
      ]);
    }
  });
});
