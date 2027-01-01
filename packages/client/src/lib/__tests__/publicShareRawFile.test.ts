// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PublicShareDirectConnection,
  PublicShareNotServedHereError,
} from "../publicShareDirectConnection";
import {
  PUBLIC_SHARE_FILE_CHUNK_BYTES,
  PublicShareFileReader,
  readPublicShareFileBlob,
  streamPublicShareFile,
} from "../publicShareRawFile";
import { rangeAnswer, stubRelay } from "./relayFileServer";

const location = {
  path: "/public-api/shares/s/files/raw?path=a.mp4",
  relayUrl: "wss://relay.example/ws",
  relayUsername: "host",
};
const file = Uint8Array.from(
  { length: PUBLIC_SHARE_FILE_CHUNK_BYTES * 2 + 5 },
  (_, index) => index % 251,
);
const failure = (status: number, error: string) => ({
  status,
  headers: { "content-type": "application/json" },
  body: { error } as never,
});

async function bytesOf(blob: Blob) {
  return Buffer.from(await blob.arrayBuffer());
}

describe("public share raw files", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("streams a large file as ranges over one connection, as it is read", async () => {
    const { requests, sockets } = stubRelay(({ headers }) =>
      rangeAnswer(file, "video/mp4", headers?.Range),
    );
    const response = await streamPublicShareFile(location);
    expect(response.headers.get("content-length")).toBe(String(file.length));
    expect(response.headers.get("content-type")).toBe("video/mp4");
    // Nothing beyond the first range until the disk takes it.
    expect(requests).toHaveLength(1);

    expect(Buffer.from(await response.arrayBuffer()).equals(file)).toBe(true);
    const chunk = PUBLIC_SHARE_FILE_CHUNK_BYTES;
    expect(requests.map(({ headers }) => headers?.Range)).toEqual([
      `bytes=0-${chunk - 1}`,
      `bytes=${chunk}-${2 * chunk - 1}`,
      `bytes=${2 * chunk}-${3 * chunk - 1}`,
    ]);
    // The attachment form relays exact bytes whatever the type.
    expect(requests[0]?.path).toBe(`${location.path}&download=true`);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.readyState).toBe(3);
  });

  it("takes the whole file from a server that ignores ranges", async () => {
    stubRelay(() => ({
      status: 200,
      headers: { "content-type": "video/mp4" },
      body: { _binary: true, data: btoa("old") } as never,
    }));
    const blob = await readPublicShareFileBlob(location);
    expect((await bytesOf(blob)).toString()).toBe("old");
  });

  it("gives the server's own reason for refusing a file", async () => {
    stubRelay(() => failure(413, "Response exceeds the 8 MiB relay limit"));
    await expect(readPublicShareFileBlob(location)).rejects.toThrow(
      "Response exceeds the 8 MiB relay limit",
    );
  });

  it("reads a range again over a new connection when one is lost", async () => {
    let drops = 1;
    const { sockets } = stubRelay(({ headers }) => {
      if (!headers?.Range?.startsWith("bytes=0-") && drops-- > 0) return null;
      return rangeAnswer(file, "video/mp4", headers?.Range);
    });
    const blob = await readPublicShareFileBlob(location);
    expect((await bytesOf(blob)).equals(file)).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it("refuses to join ranges of two versions of a file", async () => {
    stubRelay(({ headers }) => {
      const answer = rangeAnswer(file, "video/mp4", headers?.Range);
      if (!headers?.Range?.startsWith("bytes=0-"))
        answer.headers = { ...answer.headers, etag: '"v2"' };
      return answer;
    });
    await expect(readPublicShareFileBlob(location)).rejects.toThrow(
      "The file changed while it was being read",
    );
  });

  it("refuses a range that carries nothing, rather than ask for it forever", async () => {
    for (const contentRange of [
      `bytes 0--1/${file.length}`,
      "bytes 1-0/9",
      "bytes 0-0/9",
      "bytes 0-2/2",
    ]) {
      const { requests } = stubRelay(() => ({
        status: 206,
        headers: { "content-range": contentRange },
        body: {
          _binary: true,
          data: contentRange.endsWith("/2") ? btoa("abc") : "",
        } as never,
      }));
      await expect(readPublicShareFileBlob(location)).rejects.toThrow(
        "Share returned an invalid file range",
      );
      expect(requests).toHaveLength(1);
    }
    // The end before the start only shows past the file's beginning.
    const { requests } = stubRelay(({ headers }) => {
      const answer = rangeAnswer(file, "video/mp4", headers?.Range);
      const start = Number(/=(\d+)/.exec(headers?.Range ?? "")?.[1]);
      return start === 0
        ? answer
        : {
            ...answer,
            headers: {
              ...answer.headers,
              "content-range": `bytes ${start}-${start - 1}/${file.length}`,
            },
            body: { _binary: true, data: "" } as never,
          };
    });
    await expect(readPublicShareFileBlob(location)).rejects.toThrow(
      "Share returned an invalid file range",
    );
    expect(requests).toHaveLength(2);
  });

  it("does not ask again once a range has run out its time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { requests } = stubRelay(() => new Promise<never>(() => undefined));
    const read = readPublicShareFileBlob(location);
    const failed = expect(read).rejects.toThrow("Share request timed out");
    await vi.advanceTimersByTimeAsync(120_000);
    await failed;
    expect(requests).toHaveLength(1);
  });

  it("closes its connection after streaming an empty file", async () => {
    const { sockets } = stubRelay(() => ({
      status: 416,
      headers: { "content-range": "bytes */0" },
      body: null as never,
    }));
    const response = await streamPublicShareFile(location);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(sockets.map(({ readyState }) => readyState)).toEqual([3]);
  });

  it("serves the latest seek before places the reader has left", async () => {
    const { requests } = stubRelay(({ headers }) =>
      rangeAnswer(file, "video/mp4", headers?.Range),
    );
    const controller = new AbortController();
    const reader = new PublicShareFileReader(location, controller.signal);
    await Promise.all([1, 2, 3].map((start) => reader.read(start, start)));
    expect(requests.map(({ headers }) => headers?.Range)).toEqual([
      "bytes=1-1",
      "bytes=3-3",
      "bytes=2-2",
    ]);
    controller.abort();
  });

  it("reads a link without a relay from this origin", async () => {
    const fetchMock = vi.fn(async () =>
      fetchMock.mock.calls.length === 1
        ? new Response("direct")
        : Response.json({ error: "File not found" }, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const direct = { ...location, relayUsername: "" };
    await readPublicShareFileBlob(direct);
    expect(fetchMock).toHaveBeenCalledWith(location.path, expect.anything());
    await expect(readPublicShareFileBlob(direct)).rejects.toThrow(
      "File not found",
    );
  });

  it("tells a site that serves no shares from a server briefly away", async () => {
    const html = { "content-type": "text/html" };
    const read = (status: number) => {
      vi.stubGlobal(
        "fetch",
        async () => new Response("", { status, headers: html }),
      );
      return new PublicShareDirectConnection().request("/public-api/shares/s");
    };
    for (const status of [200, 404, 405])
      await expect(read(status)).rejects.toBeInstanceOf(
        PublicShareNotServedHereError,
      );
    for (const status of [502, 503])
      await expect(read(status)).rejects.toMatchObject({
        name: "PublicShareRelayError",
        retryable: true,
      });
    await expect(read(403)).rejects.toMatchObject({ retryable: false });
  });
});
