// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ASSETS_NOT_FOUND_PATH,
  parseArgs,
  retainPreviousAssetGeneration,
  validateAssetGenerationManifest,
} from "./retain-previous-asset-generation.mjs";

const temporaryDirectories: string[] = [];

function asset(path: string, body: string, contentType: string) {
  const bytes = Buffer.from(body);
  return {
    path,
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    contentType,
  };
}

async function createRemoteBuild(
  files: Record<string, string> = {
    "assets/main-New_Hash.js": "new",
    "assets/main-New_Hash.js.map": "map",
  },
) {
  const distPath = await mkdtemp(join(tmpdir(), "ya-asset-generation-"));
  temporaryDirectories.push(distPath);
  await mkdir(join(distPath, "assets"), { recursive: true });
  for (const [relPath, body] of Object.entries(files)) {
    const fullPath = join(distPath, relPath);
    await mkdir(join(fullPath, ".."), { recursive: true });
    await writeFile(fullPath, body);
  }
  return distPath;
}

function createOriginFetch(
  manifest: unknown,
  files: Record<string, { body: string; contentType: string; status?: number }>,
) {
  const requests: string[] = [];
  const fetchImpl = async (input: URL | RequestInfo) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/asset-generation.json")) {
      return Response.json(manifest);
    }
    const pathname = new URL(url).pathname.replace(/^\//u, "");
    const entry = files[pathname];
    if (!entry) {
      return new Response("missing", { status: 404 });
    }
    return new Response(entry.body, {
      status: entry.status ?? 200,
      headers: { "Content-Type": entry.contentType },
    });
  };
  return { fetchImpl, requests };
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("previous asset generation retention", () => {
  it("transitions v2 to v3, retains old assets, and writes assets/404.html", async () => {
    const distPath = await createRemoteBuild();
    const now = new Date("2026-11-28T20:00:00.000Z");
    const { fetchImpl, requests } = createOriginFetch(
      {
        schemaVersion: 2,
        assets: [
          asset("assets/main-Old_Hash.js", "old", "application/javascript"),
          asset("assets/shared-SameHash.css", "shared", "text/css"),
        ],
      },
      {
        "assets/main-Old_Hash.js": {
          body: "old",
          contentType: "application/javascript",
        },
        "assets/shared-SameHash.css": {
          body: "shared",
          contentType: "text/css; charset=utf-8",
        },
      },
    );

    const result = await retainPreviousAssetGeneration({
      distPath,
      previousOrigin: "https://latest.example/",
      commitSha: "abcdef1234567",
      now,
      fetchImpl,
    });

    expect(result).toMatchObject({
      currentAssetCount: 1,
      retainedAssetCount: 2,
      retainedGenerationCount: 1,
      prunedGenerationCount: 0,
      previousManifestFound: true,
    });
    expect(
      await readFile(join(distPath, "assets", "main-Old_Hash.js"), "utf8"),
    ).toBe("old");
    expect(
      await readFile(join(distPath, ASSETS_NOT_FOUND_PATH), "utf8"),
    ).toContain("Not Found");
    expect(
      JSON.parse(
        await readFile(join(distPath, "asset-generation.json"), "utf8"),
      ),
    ).toEqual({
      schemaVersion: 3,
      generatedAt: now.toISOString(),
      commitSha: "abcdef1234567",
      assets: [
        asset("assets/main-New_Hash.js", "new", "application/javascript"),
      ],
      retainedGenerations: [
        {
          generatedAt: now.toISOString(),
          assets: [
            asset("assets/main-Old_Hash.js", "old", "application/javascript"),
            asset("assets/shared-SameHash.css", "shared", "text/css"),
          ],
        },
      ],
    });
    expect(requests).toHaveLength(3);
  });

  it("chains multiple generations, deduplicates newest-first, and handles reappearing assets", async () => {
    const gen1At = new Date("2026-11-26T10:00:00.000Z");
    const gen2At = new Date("2026-11-27T10:00:00.000Z");
    const gen3At = new Date("2026-11-28T10:00:00.000Z");

    const distPath = await createRemoteBuild({
      "assets/main-Gen3.js": "gen3",
      "assets/chunk-Reappear.js": "reappear",
      "assets/shared-Stable.css": "stable",
    });

    const previousManifest = {
      schemaVersion: 3,
      generatedAt: gen2At.toISOString(),
      assets: [
        asset("assets/main-Gen2.js", "gen2", "application/javascript"),
        asset("assets/shared-Stable.css", "stable", "text/css"),
      ],
      retainedGenerations: [
        {
          generatedAt: gen1At.toISOString(),
          assets: [
            asset("assets/main-Gen1.js", "gen1", "application/javascript"),
            asset(
              "assets/chunk-Reappear.js",
              "reappear",
              "application/javascript",
            ),
          ],
        },
      ],
    };

    const { fetchImpl } = createOriginFetch(previousManifest, {
      "assets/main-Gen2.js": {
        body: "gen2",
        contentType: "application/javascript",
      },
      "assets/main-Gen1.js": {
        body: "gen1",
        contentType: "application/javascript",
      },
    });

    const result = await retainPreviousAssetGeneration({
      distPath,
      previousOrigin: "https://latest.example/",
      now: gen3At,
      fetchImpl,
    });

    expect(result.retainedGenerationCount).toBe(2);
    expect(result.retainedAssetCount).toBe(2);
    expect(
      await readFile(join(distPath, "assets", "main-Gen1.js"), "utf8"),
    ).toBe("gen1");
    expect(
      await readFile(join(distPath, "assets", "main-Gen2.js"), "utf8"),
    ).toBe("gen2");

    const written = JSON.parse(
      await readFile(join(distPath, "asset-generation.json"), "utf8"),
    );
    expect(written.retainedGenerations).toEqual([
      {
        generatedAt: gen2At.toISOString(),
        assets: [
          asset("assets/main-Gen2.js", "gen2", "application/javascript"),
        ],
      },
      {
        generatedAt: gen1At.toISOString(),
        assets: [
          asset("assets/main-Gen1.js", "gen1", "application/javascript"),
        ],
      },
    ]);
  });

  it("fails closed on conflicting immutable metadata even in a generation that would be pruned", async () => {
    const distPath = await createRemoteBuild({
      "assets/shared-Hash.js": "current-bytes",
    });

    const { fetchImpl } = createOriginFetch(
      {
        schemaVersion: 3,
        generatedAt: "2026-11-28T10:00:00.000Z",
        assets: [asset("assets/n1.js", "n1", "application/javascript")],
        retainedGenerations: [
          {
            generatedAt: "2026-11-27T10:00:00.000Z",
            assets: [asset("assets/n2.js", "n2", "application/javascript")],
          },
          {
            generatedAt: "2026-11-20T10:00:00.000Z",
            assets: [
              asset(
                "assets/shared-Hash.js",
                "different-bytes",
                "application/javascript",
              ),
            ],
          },
        ],
      },
      {
        "assets/n1.js": { body: "n1", contentType: "application/javascript" },
        "assets/n2.js": { body: "n2", contentType: "application/javascript" },
      },
    );

    // Even with maxGenerations=1 (which would prune N-2 and N-3), the
    // conflicting metadata at assets/shared-Hash.js must still fail closed.
    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        maxGenerations: 1,
        now: new Date("2026-11-28T12:00:00.000Z"),
        fetchImpl,
      }),
    ).rejects.toThrow("Conflicting immutable asset metadata");
  });

  it("stages downloads so a partial copy failure neither leaves assets in dist nor allows a dirty retry", async () => {
    const distPath = await createRemoteBuild({
      "assets/cur.js": "cur",
    });
    const manifest = {
      schemaVersion: 3,
      generatedAt: "2026-11-28T10:00:00.000Z",
      assets: [
        asset("assets/old-a.js", "old-a", "application/javascript"),
        asset("assets/old-b.js", "old-b", "application/javascript"),
      ],
      retainedGenerations: [],
    };
    const { fetchImpl } = createOriginFetch(manifest, {
      "assets/old-a.js": {
        body: "old-a",
        contentType: "application/javascript",
      },
      // assets/old-b.js intentionally 404s
    });

    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        fetchImpl,
      }),
    ).rejects.toThrow("Previous asset request failed for assets/old-b.js");

    // Partial download must never have been written into distPath/assets/.
    await expect(stat(join(distPath, "assets/old-a.js"))).rejects.toThrow();

    // Retrying against the same distPath must refuse because of the marker.
    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        fetchImpl: createOriginFetch(manifest, {
          "assets/old-a.js": {
            body: "old-a",
            contentType: "application/javascript",
          },
          "assets/old-b.js": {
            body: "old-b",
            contentType: "application/javascript",
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("non-fresh build output");
  });

  it("rejects concurrent invocations against the same build directory", async () => {
    const distPath = await createRemoteBuild({ "assets/cur.js": "cur" });
    const manifest = {
      schemaVersion: 3,
      generatedAt: "2026-11-28T10:00:00.000Z",
      assets: [asset("assets/old.js", "old", "application/javascript")],
      retainedGenerations: [],
    };
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstFetchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstFetchStarted = resolve;
    });

    const first = retainPreviousAssetGeneration({
      distPath,
      previousOrigin: "https://latest.example/",
      fetchImpl: async (input: URL | RequestInfo) => {
        firstFetchStarted();
        await gate;
        if (String(input).endsWith("/asset-generation.json")) {
          return Response.json(manifest);
        }
        return new Response("old", {
          headers: { "Content-Type": "application/javascript" },
        });
      },
    });

    await started;
    // Second concurrent invocation must fail immediately on the marker before
    // inventory/downloads can race with the first.
    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        fetchImpl: createOriginFetch(manifest, {
          "assets/old.js": {
            body: "old",
            contentType: "application/javascript",
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("non-fresh build output");

    releaseFirst();
    const result = await first;
    expect(result.retainedAssetCount).toBe(1);
    // And a follow-up run after completion must also fail on asset-generation.json.
    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        fetchImpl: createOriginFetch(manifest, {
          "assets/old.js": {
            body: "old",
            contentType: "application/javascript",
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("non-fresh build output");
  });

  it("prunes N-2 and older independently by age, generation count, bytes, deployment files, and lowered caps", async () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const orderedManifest = {
      schemaVersion: 3,
      generatedAt: "2026-11-28T11:00:00.000Z", // N-1 (1h old)
      assets: [asset("assets/n1.js", "n1", "application/javascript")],
      retainedGenerations: [
        {
          generatedAt: "2026-11-27T11:00:00.000Z", // N-2 (25h old)
          assets: [
            asset("assets/n2-a.js", "aaaa", "application/javascript"),
            asset("assets/n2-b.js", "bbbb", "application/javascript"),
          ],
        },
        {
          generatedAt: "2026-11-24T11:00:00.000Z", // N-3 (97h old)
          assets: [asset("assets/n3.js", "cccccc", "application/javascript")],
        },
      ],
    };
    const originFiles = {
      "assets/n1.js": { body: "n1", contentType: "application/javascript" },
      "assets/n2-a.js": { body: "aaaa", contentType: "application/javascript" },
      "assets/n2-b.js": { body: "bbbb", contentType: "application/javascript" },
      "assets/n3.js": { body: "cccccc", contentType: "application/javascript" },
    };

    // 1. Age pruning: maxAgeHours=48 keeps N-1 (1h) and N-2 (25h), drops N-3 (97h).
    const distAge = await createRemoteBuild({ "assets/cur.js": "cur" });
    const ageResult = await retainPreviousAssetGeneration({
      distPath: distAge,
      previousOrigin: "https://latest.example/",
      maxAgeHours: 48,
      now,
      fetchImpl: createOriginFetch(orderedManifest, originFiles).fetchImpl,
    });
    expect(ageResult.retainedGenerationCount).toBe(2);
    expect(ageResult.prunedGenerationCount).toBe(1);
    await expect(stat(join(distAge, "assets/n3.js"))).rejects.toThrow();

    // 2. Generation-count pruning: maxGenerations=1 keeps only N-1.
    const distCount = await createRemoteBuild({ "assets/cur.js": "cur" });
    const countResult = await retainPreviousAssetGeneration({
      distPath: distCount,
      previousOrigin: "https://latest.example/",
      maxGenerations: 1,
      now,
      fetchImpl: createOriginFetch(orderedManifest, originFiles).fetchImpl,
    });
    expect(countResult.retainedGenerationCount).toBe(1);
    expect(countResult.prunedGenerationCount).toBe(2);

    // 3. Lowering maxTotalAssets and maxAssetBytes drops optional older generations
    // instead of failing while parsing the larger live manifest.
    const distLowered = await createRemoteBuild({ "assets/cur.js": "cur" });
    const loweredResult = await retainPreviousAssetGeneration({
      distPath: distLowered,
      previousOrigin: "https://latest.example/",
      maxTotalAssets: 2, // cur + n1 fit; n2 would exceed
      maxAssetBytes: 5, // cur (3B) + n1 (2B) fit; n3 (6B) would exceed
      now,
      fetchImpl: createOriginFetch(orderedManifest, originFiles).fetchImpl,
    });
    expect(loweredResult.retainedGenerationCount).toBe(1);
    expect(loweredResult.prunedGenerationCount).toBe(2);

    // 4. Byte pruning: allows n1 (2B) + n2 (8B) = 10B, prunes n3 (6B).
    const distBytes = await createRemoteBuild({ "assets/cur.js": "cur" });
    const bytesResult = await retainPreviousAssetGeneration({
      distPath: distBytes,
      previousOrigin: "https://latest.example/",
      maxRetainedBytes: 10,
      now,
      fetchImpl: createOriginFetch(orderedManifest, originFiles).fetchImpl,
    });
    expect(bytesResult.retainedGenerationCount).toBe(2);
    expect(bytesResult.prunedGenerationCount).toBe(1);

    // 5. Deployment file cap counts .map files too: cur.js + cur.js.map + manifest + 404.html = 4 base files.
    const distFiles = await createRemoteBuild({
      "assets/cur.js": "cur",
      "assets/cur.js.map": "map",
    });
    const filesResult = await retainPreviousAssetGeneration({
      distPath: distFiles,
      previousOrigin: "https://latest.example/",
      maxDeploymentFiles: 5,
      now,
      fetchImpl: createOriginFetch(orderedManifest, originFiles).fetchImpl,
    });
    expect(filesResult.retainedGenerationCount).toBe(1);
    expect(filesResult.prunedGenerationCount).toBe(2);
    await expect(stat(join(distFiles, "assets/n2-a.js"))).rejects.toThrow();

    // 6. Mandatory N-1 exceeding hard cap fails publication explicitly.
    const distOverCap = await createRemoteBuild({ "assets/cur.js": "cur" });
    await expect(
      retainPreviousAssetGeneration({
        distPath: distOverCap,
        previousOrigin: "https://latest.example/",
        maxRetainedBytes: 1,
        now,
        fetchImpl: createOriginFetch(orderedManifest, originFiles).fetchImpl,
      }),
    ).rejects.toThrow("Mandatory previous generation");
  });

  it("enforces timeout through body consumption and bounds streams without Content-Length", async () => {
    const manifest = {
      schemaVersion: 3,
      generatedAt: "2026-11-28T10:00:00.000Z",
      assets: [asset("assets/slow.js", "hello", "application/javascript")],
      retainedGenerations: [],
    };

    // Headers arrive immediately, body stalls past 30ms timeout.
    const distSlow = await createRemoteBuild({ "assets/cur.js": "cur" });
    await expect(
      retainPreviousAssetGeneration({
        distPath: distSlow,
        previousOrigin: "https://latest.example/",
        fetchTimeoutMs: 30,
        fetchImpl: async (input: URL | RequestInfo) => {
          if (String(input).endsWith("/asset-generation.json")) {
            return Response.json(manifest);
          }
          const stream = new ReadableStream({
            start(controller) {
              setTimeout(() => {
                try {
                  controller.enqueue(new TextEncoder().encode("hello"));
                  controller.close();
                } catch {
                  // already cancelled
                }
              }, 150);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "application/javascript" },
          });
        },
      }),
    ).rejects.toThrow("timed out");

    // Streaming response without Content-Length that exceeds maxAssetBytes.
    const distBig = await createRemoteBuild({ "assets/cur.js": "cur" });
    await expect(
      retainPreviousAssetGeneration({
        distPath: distBig,
        previousOrigin: "https://latest.example/",
        maxAssetBytes: 4,
        fetchImpl: async (input: URL | RequestInfo) => {
          if (String(input).endsWith("/asset-generation.json")) {
            return Response.json({
              schemaVersion: 1,
              assets: ["assets/huge.js"],
            });
          }
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("1234567890"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "application/javascript" },
          });
        },
      }),
    ).rejects.toThrow("size exceeds limit");
  });

  it("rejects out-of-order retainedGenerations timestamps", () => {
    expect(() =>
      validateAssetGenerationManifest({
        schemaVersion: 3,
        generatedAt: "2026-11-27T10:00:00.000Z",
        assets: [asset("assets/a.js", "a", "application/javascript")],
        retainedGenerations: [
          {
            generatedAt: "2026-11-28T10:00:00.000Z",
            assets: [asset("assets/b.js", "b", "application/javascript")],
          },
        ],
      }),
    ).toThrow("must not be newer than the preceding generation");
  });

  it("refuses to run on a non-fresh dist directory containing asset-generation.json", async () => {
    const distPath = await createRemoteBuild({
      "assets/cur.js": "cur",
      "asset-generation.json": "{}",
    });
    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        bootstrap: true,
        fetchImpl: async () => new Response("missing", { status: 404 }),
      }),
    ).rejects.toThrow("non-fresh build output");
  });

  it("ignores pre-existing assets/404.html during current asset collection and rejects it in manifests", async () => {
    const distPath = await createRemoteBuild({
      "assets/cur.js": "cur",
      "assets/404.html": "old 404",
    });
    const result = await retainPreviousAssetGeneration({
      distPath,
      previousOrigin: "https://latest.example/",
      bootstrap: true,
      fetchImpl: async () => new Response("missing", { status: 404 }),
    });
    expect(result.currentAssetCount).toBe(1);

    expect(() =>
      validateAssetGenerationManifest({
        schemaVersion: 2,
        assets: [asset("assets/404.html", "x", "text/html")],
      }),
    ).toThrow("cannot reference reserved assets/404.html");
  });

  it("requires an explicit one-time bootstrap for the SPA fallback", async () => {
    const distPath = await createRemoteBuild();
    const fetchImpl = async () =>
      new Response("<html></html>", {
        headers: { "Content-Type": "text/html" },
      });

    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        fetchImpl,
      }),
    ).rejects.toThrow("Previous asset manifest returned text/html");

    const distPathBootstrap = await createRemoteBuild();
    const result = await retainPreviousAssetGeneration({
      distPath: distPathBootstrap,
      previousOrigin: "https://latest.example/",
      bootstrap: true,
      fetchImpl,
    });

    expect(result.previousManifestFound).toBe(false);
    expect(result.retainedAssetCount).toBe(0);

    const distPath2 = await createRemoteBuild();
    await expect(
      retainPreviousAssetGeneration({
        distPath: distPath2,
        previousOrigin: "https://latest.example/",
        bootstrap: true,
        fetchImpl: async () => Response.json({ schemaVersion: 2, assets: [] }),
      }),
    ).rejects.toThrow("a previous asset manifest exists");

    const distPath3 = await createRemoteBuild();
    await expect(
      retainPreviousAssetGeneration({
        distPath: distPath3,
        previousOrigin: "https://latest.example/",
        fetchImpl: async () => new Response("missing", { status: 404 }),
      }),
    ).rejects.toThrow("--bootstrap is required");
  });

  it("rejects traversal, duplicates, mismatched path media types, non-200 status, and missing prior assets", async () => {
    expect(() =>
      validateAssetGenerationManifest({
        schemaVersion: 1,
        assets: ["assets/../secret", "assets/../secret"],
      }),
    ).toThrow("normalized asset path");

    expect(() =>
      validateAssetGenerationManifest({
        schemaVersion: 2,
        assets: [asset("assets/main-Old.js", "old", "text/html")],
      }),
    ).toThrow("does not match path media type");

    const distPath = await createRemoteBuild();
    await expect(
      retainPreviousAssetGeneration({
        distPath,
        previousOrigin: "https://latest.example/",
        fetchImpl: async (input: URL | RequestInfo) =>
          String(input).endsWith("/asset-generation.json")
            ? Response.json({
                schemaVersion: 2,
                assets: [
                  asset(
                    "assets/main-Old_Hash.js",
                    "old",
                    "application/javascript",
                  ),
                ],
              })
            : new Response("missing", { status: 404 }),
      }),
    ).rejects.toThrow("Previous asset request failed");

    const distPath206 = await createRemoteBuild();
    await expect(
      retainPreviousAssetGeneration({
        distPath: distPath206,
        previousOrigin: "https://latest.example/",
        fetchImpl: async (input: URL | RequestInfo) =>
          String(input).endsWith("/asset-generation.json")
            ? Response.json({
                schemaVersion: 2,
                assets: [
                  asset(
                    "assets/main-Old_Hash.js",
                    "old",
                    "application/javascript",
                  ),
                ],
              })
            : new Response("old", {
                status: 206,
                headers: { "Content-Type": "application/javascript" },
              }),
      }),
    ).rejects.toThrow("Previous asset request failed");
  });

  it("rejects 200 HTML asset fallbacks and metadata mismatches", async () => {
    const cases = [
      {
        name: "type",
        metadata: asset(
          "assets/main-Old_Hash.js",
          "old",
          "application/javascript",
        ),
        response: new Response("<html>fallback</html>", {
          headers: { "Content-Type": "text/html" },
        }),
        error: "Previous asset type mismatch",
      },
      {
        name: "size",
        metadata: {
          ...asset("assets/main-Old_Hash.js", "old", "application/javascript"),
          size: 99,
        },
        response: new Response("old", {
          headers: { "Content-Type": "application/javascript" },
        }),
        error: "Previous asset size mismatch",
      },
      {
        name: "hash",
        metadata: {
          ...asset("assets/main-Old_Hash.js", "old", "application/javascript"),
          sha256: "0".repeat(64),
        },
        response: new Response("old", {
          headers: { "Content-Type": "application/javascript" },
        }),
        error: "Previous asset SHA-256 mismatch",
      },
    ];

    for (const testCase of cases) {
      const distPath = await createRemoteBuild();
      await expect(
        retainPreviousAssetGeneration({
          distPath,
          previousOrigin: "https://latest.example/",
          fetchImpl: async (input: URL | RequestInfo) =>
            String(input).endsWith("/asset-generation.json")
              ? Response.json({
                  schemaVersion: 2,
                  assets: [testCase.metadata],
                })
              : testCase.response.clone(),
        }),
        testCase.name,
      ).rejects.toThrow(testCase.error);
    }
  });

  it("transitions a legacy v1 manifest, verifies overlapping bytes, and records metadata in v3", async () => {
    const distPath = await createRemoteBuild({
      "assets/main-New_Hash.js": "new",
      "assets/shared.js": "shared-v1",
    });
    const now = new Date("2026-11-28T20:00:00.000Z");

    const result = await retainPreviousAssetGeneration({
      distPath,
      previousOrigin: "https://latest.example/",
      now,
      fetchImpl: async (input: URL | RequestInfo) => {
        const url = String(input);
        if (url.endsWith("/asset-generation.json")) {
          return Response.json({
            schemaVersion: 1,
            assets: ["assets/main-Old_Hash.js", "assets/shared.js"],
          });
        }
        if (url.endsWith("/assets/shared.js")) {
          return new Response("shared-v1", {
            headers: { "Content-Type": "text/javascript" },
          });
        }
        return new Response("legacy", {
          headers: { "Content-Type": "text/javascript" },
        });
      },
    });

    expect(result.retainedAssetCount).toBe(1);
    const written = JSON.parse(
      await readFile(join(distPath, "asset-generation.json"), "utf8"),
    );
    expect(written.retainedGenerations).toEqual([
      {
        generatedAt: now.toISOString(),
        assets: [
          asset("assets/main-Old_Hash.js", "legacy", "application/javascript"),
        ],
      },
    ]);

    // Conflicting overlap bytes in v1 must fail closed.
    const distConflict = await createRemoteBuild({
      "assets/shared.js": "current-bytes",
    });
    await expect(
      retainPreviousAssetGeneration({
        distPath: distConflict,
        previousOrigin: "https://latest.example/",
        fetchImpl: async (input: URL | RequestInfo) =>
          String(input).endsWith("/asset-generation.json")
            ? Response.json({ schemaVersion: 1, assets: ["assets/shared.js"] })
            : new Response("prior-different-bytes", {
                headers: { "Content-Type": "text/javascript" },
              }),
      }),
    ).rejects.toThrow("Conflicting immutable asset metadata");
  });

  it("parses explicit deployment inputs and retention options", () => {
    expect(
      parseArgs([
        "--dist",
        "packages/client/dist-remote",
        "--previous-origin",
        "https://latest.example",
        "--commit-sha",
        "ABCDEF1234",
        "--max-age-hours",
        "72",
        "--max-generations",
        "10",
        "--max-total-assets",
        "3000",
        "--max-deployment-files",
        "10000",
        "--max-retained-bytes",
        "1048576",
        "--max-asset-bytes",
        "524288",
      ]),
    ).toMatchObject({
      previousOrigin: "https://latest.example/",
      bootstrap: false,
      commitSha: "abcdef1234",
      maxAgeHours: 72,
      maxGenerations: 10,
      maxTotalAssets: 3000,
      maxDeploymentFiles: 10000,
      maxRetainedBytes: 1048576,
      maxAssetBytes: 524288,
    });
    expect(
      parseArgs(["--previous-origin", "https://latest.example", "--bootstrap"]),
    ).toMatchObject({ bootstrap: true });
  });
});
