import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Plugin } from "vite";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Below this size, encoding saves less than one network packet. */
const MIN_ENCODED_BYTES = 1024;

/**
 * Write `.br` and `.gz` siblings beside each generated text asset, for the
 * server's static route (`packages/server/src/frontend/static.ts`) to select.
 * Only content-addressed `assets/` output qualifies: a sibling of a file with
 * a stable name could outlive the bytes it encodes.
 */
export function precompressedAssetsPlugin(): Plugin {
  return {
    name: "vite-plugin-precompressed-assets",
    apply: "build",
    async writeBundle({ dir }, bundle) {
      if (!dir) return;
      await Promise.all(
        Object.keys(bundle)
          .filter((name) => /^assets\/[^/]+\.(?:m?js|css|svg|json)$/.test(name))
          .map(async (name) => {
            const file = join(dir, name);
            const bytes = await readFile(file);
            if (bytes.length < MIN_ENCODED_BYTES) return;
            // Quality 11 is 7% smaller but takes about nine times as long,
            // and this runs on every development client rebuild.
            const [brotli, gzipped] = await Promise.all([
              brotliAsync(bytes, {
                params: {
                  [constants.BROTLI_PARAM_QUALITY]: 9,
                  [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
                },
              }),
              gzipAsync(bytes, { level: 9 }),
            ]);
            await Promise.all([
              writeFile(`${file}.br`, brotli),
              writeFile(`${file}.gz`, gzipped),
            ]);
          }),
      );
    },
  };
}
