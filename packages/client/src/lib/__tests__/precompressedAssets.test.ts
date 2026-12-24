// @vitest-environment node
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { build } from "vite";
import { precompressedAssetsPlugin } from "../../../vite-plugin-precompressed-assets";

let root: string;
beforeEach(async () => {
  // Resolve symlinked tmpdir roots (e.g. macOS /var -> /private/var) so Vite's
  // build-html plugin computes a relative path inside `root` for `index.html`.
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-precompressed-")));
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

it("writes faithful siblings for generated text assets only", async () => {
  await writeFile(
    join(root, "index.html"),
    '<script type="module" src="./main.js"></script>',
  );
  await writeFile(
    join(root, "main.js"),
    `import("./tiny.js"); document.title = ${JSON.stringify("text ".repeat(1000))};`,
  );
  await writeFile(join(root, "tiny.js"), "document.title = 'tiny';");
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [precompressedAssetsPlugin()],
  });
  const assets = join(root, "dist/assets");
  const names = await readdir(assets);
  const main = names.find((name) => /^index-.*\.js$/.test(name)) ?? "";
  expect(names.filter((name) => /\.(br|gz)$/.test(name)).sort()).toEqual([
    `${main}.br`,
    `${main}.gz`,
  ]);
  const bytes = await readFile(join(assets, main));
  const br = await readFile(join(assets, `${main}.br`));
  const gz = await readFile(join(assets, `${main}.gz`));
  expect(brotliDecompressSync(br).equals(bytes)).toBe(true);
  expect(gunzipSync(gz).equals(bytes)).toBe(true);
  expect(await readdir(join(root, "dist"))).toEqual(["assets", "index.html"]);
});
