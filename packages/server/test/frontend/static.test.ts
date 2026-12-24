import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createStaticRoutes,
  isImmutableClientAssetPath,
  isPathInsideDirectory,
} from "../../src/frontend/static.js";

describe("static file path containment", () => {
  it("rejects sibling paths that share the dist directory prefix", () => {
    const root = path.resolve("/tmp/yep-static-test/dist");
    const sibling = path.resolve("/tmp/yep-static-test/dist-secret/file.txt");

    expect(isPathInsideDirectory(path.join(root, "assets/app.js"), root)).toBe(
      true,
    );
    expect(isPathInsideDirectory(sibling, root)).toBe(false);
    expect(
      isPathInsideDirectory(path.resolve(root, "../secret.txt"), root),
    ).toBe(false);
  });
});

describe("static asset cache headers", () => {
  it("recognizes the Vite asset namespace without assuming hex hashes", () => {
    expect(isImmutableClientAssetPath("/assets/main-xsEJeyVm.js")).toBe(true);
    expect(isImmutableClientAssetPath("/assets/useActivity--Osp0_q4.js")).toBe(
      true,
    );
    expect(isImmutableClientAssetPath("/assets/index-BPXPYV9_.css")).toBe(true);
    expect(isImmutableClientAssetPath("/index.html")).toBe(false);
    expect(isImmutableClientAssetPath("/sw.js")).toBe(false);
    expect(isImmutableClientAssetPath("/assets/nested/file.js")).toBe(false);
  });

  it("serves generated assets as immutable and entry files as mutable", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "yep-static-test-"));
    try {
      fs.mkdirSync(path.join(root, "assets"));
      fs.writeFileSync(path.join(root, "assets", "main-BPXPYV9_.js"), "js");
      fs.writeFileSync(path.join(root, "sw.js"), "sw");
      fs.writeFileSync(path.join(root, "index.html"), "<main>YA</main>");
      const routes = createStaticRoutes({ distPath: root });

      const assetResponse = await routes.request("/assets/main-BPXPYV9_.js");
      const workerResponse = await routes.request("/sw.js");

      expect(assetResponse.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(workerResponse.headers.get("cache-control")).toBe(
        "public, max-age=0, must-revalidate",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("static app document security headers", () => {
  it("serves the app with a restrictive content security policy", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "yep-static-test-"));
    try {
      fs.writeFileSync(path.join(root, "index.html"), "<main>YA</main>");
      const routes = createStaticRoutes({ distPath: root });

      const response = await routes.request("/");
      const policy = response.headers.get("content-security-policy");

      expect(response.status).toBe(200);
      expect(policy).toContain("default-src 'self'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("connect-src 'self' http: https: ws: wss:");
      expect(policy).toContain(
        "frame-ancestors 'self' tauri://localhost https://tauri.localhost",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("encoded asset representations", () => {
  const script = Buffer.from("export const value = 1;\n".repeat(20_000));
  const br = brotliCompressSync(script);
  const gz = gzipSync(script);
  let root: string;
  let server: ReturnType<typeof serve>;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "yep-static-test-"));
    const assets = path.join(root, "assets");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(root, "index.html"), "<main>YA</main>");
    fs.writeFileSync(path.join(root, "sw.js"), "sw");
    fs.writeFileSync(path.join(assets, "main-B_x9YV9Q.js"), script);
    fs.writeFileSync(path.join(assets, "main-B_x9YV9Q.js.br"), br);
    fs.writeFileSync(path.join(assets, "main-B_x9YV9Q.js.gz"), gz);
    fs.writeFileSync(path.join(assets, "gzip-only-D3zWbkxu.js"), script);
    fs.writeFileSync(path.join(assets, "gzip-only-D3zWbkxu.js.gz"), gz);
    fs.writeFileSync(path.join(assets, "small-D3zWbkxu.css"), "a{}");
    fs.writeFileSync(path.join(assets, "font-D3zWbkxu.woff2"), "font");
    fs.writeFileSync(path.join(assets, "font-D3zWbkxu.woff2.br"), "wrong");
    server = serve({
      fetch: createStaticRoutes({ distPath: root }).fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise((resolve) => server.once("listening", resolve));
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Raw bytes as sent; fetch would decode them and hide the length. */
  function request(
    url: string,
    headers: Record<string, string> = {},
    method = "GET",
  ) {
    return new Promise<{
      status?: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      http
        .request(
          { host: "127.0.0.1", port, path: url, method, headers },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("error", reject);
            response.on("end", () =>
              resolve({
                status: response.statusCode,
                headers: response.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        )
        .on("error", reject)
        .end();
    });
  }
  const main = "/assets/main-B_x9YV9Q.js";

  it.each([
    ["gzip, deflate, br, zstd", "br", br],
    ["gzip, deflate", "gzip", gz],
    ["br;q=0.5, gzip;q=1", "gzip", gz],
    ["br;q=0, *", "gzip", gz],
    ["br;q=0, gzip;q=0", undefined, script],
    ["identity", undefined, script],
    [undefined, undefined, script],
  ])("answers Accept-Encoding %s with %s", async (accept, encoding, bytes) => {
    const response = await request(
      main,
      accept ? { "Accept-Encoding": accept } : {},
    );
    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBe(encoding);
    expect(response.headers["content-length"]).toBe(String(bytes.length));
    expect(response.headers["content-type"]).toContain(
      "application/javascript",
    );
    expect(response.headers["cache-control"]).toContain("immutable");
    expect(response.headers.vary).toBe("Accept-Encoding");
    const decode =
      encoding === "br"
        ? brotliDecompressSync
        : encoding === "gzip"
          ? gunzipSync
          : (body: Buffer) => body;
    expect(decode(response.body).equals(script)).toBe(true);
  });

  it("falls back through missing siblings", async () => {
    const accept = { "Accept-Encoding": "gzip, br" };
    const gzipOnly = await request("/assets/gzip-only-D3zWbkxu.js", accept);
    expect(gzipOnly.headers["content-encoding"]).toBe("gzip");
    const small = await request("/assets/small-D3zWbkxu.css", accept);
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.body.toString()).toBe("a{}");
  });

  it("never encodes fonts or files with stable names", async () => {
    const accept = { "Accept-Encoding": "br" };
    const font = await request("/assets/font-D3zWbkxu.woff2", accept);
    expect(font.body.toString()).toBe("font");
    expect(font.headers["content-encoding"]).toBeUndefined();
    expect(font.headers.vary).toBeUndefined();
    const worker = await request("/sw.js", accept);
    expect(worker.headers["content-encoding"]).toBeUndefined();
  });

  it("describes the selected representation for HEAD and ranges", async () => {
    const accept = { "Accept-Encoding": "br" };
    const head = await request(main, accept, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers["content-encoding"]).toBe("br");
    expect(head.headers["content-length"]).toBe(String(br.length));
    expect(head.body).toHaveLength(0);

    const range = await request(main, { ...accept, Range: "bytes=2-5" });
    expect(range.status).toBe(206);
    expect(range.headers["content-range"]).toBe(`bytes 2-5/${br.length}`);
    expect(range.body.equals(br.subarray(2, 6))).toBe(true);
  });

  it("revalidates an unchanged stable-name file without its body", async () => {
    const first = await request("/sw.js");
    const again = await request("/sw.js", {
      "If-None-Match": String(first.headers.etag),
    });
    expect(again.status).toBe(304);
    fs.writeFileSync(path.join(root, "sw.js"), "worker 2");
    const changed = await request("/sw.js", {
      "If-None-Match": String(first.headers.etag),
    });
    expect(changed.status).toBe(200);
    expect(changed.body.toString()).toBe("worker 2");
  });
});
