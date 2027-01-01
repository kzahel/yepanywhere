// @vitest-environment node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PUBLIC_SHARE_FILE_CHUNK_BYTES as CHUNK,
  type PublicShareFileLocation,
} from "../lib/publicShareRawFile";
import { openPublicSharePlayer } from "../lib/publicShareMedia";
import { rangeAnswer, stubRelay } from "../lib/__tests__/relayFileServer";

const serviceWorkerSource = readFileSync(
  resolve(import.meta.dirname, "../../public/sw.js"),
  "utf8",
);
const SCOPE = "https://viewer.test/remote/";
const location: PublicShareFileLocation = {
  path: "/public-api/shares/s/files/raw?path=a.mp4",
  relayUrl: "wss://relay.example/ws",
  relayUsername: "host",
};
const file = Uint8Array.from(
  { length: CHUNK * 2 + 5 },
  (_, index) => index % 251,
);

type Listener = (event: unknown) => unknown;

interface WorkerPage {
  id: string;
  postMessage: (data: unknown, ports: MessagePort[]) => void;
}

/** A page that answers each read with these messages; none for a silent one. */
function scriptedPage(id: string, ...replies: unknown[]): WorkerPage {
  return {
    id,
    postMessage: (_data, [port]) => {
      for (const reply of replies) port?.postMessage(reply);
    },
  };
}

/** The real worker and this page, joined by the messages browsers carry. */
function installWorker({
  current = true,
  otherPages = [] as WorkerPage[],
  onGreeting = () => undefined as void,
} = {}) {
  const workerListeners = new Map<string, Listener>();
  const pageListeners = new Set<Listener>();
  const page: WorkerPage = {
    id: "page-1",
    postMessage: (data, ports) => {
      for (const listener of pageListeners) listener({ data, ports });
    },
  };
  const workerGlobal = {
    addEventListener: (type: string, listener: Listener) =>
      workerListeners.set(type, listener),
    clients: {
      get: async (id: string) =>
        [page, ...otherPages].find((client) => client.id === id),
      matchAll: async () => [...otherPages, page],
    },
    registration: { scope: SCOPE },
  };
  const context = vm.createContext({
    Headers,
    MessageChannel,
    Promise,
    ReadableStream,
    Response,
    URL,
    clearTimeout,
    console,
    self: workerGlobal,
    setTimeout,
  });
  new vm.Script(serviceWorkerSource).runInContext(context);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {
        postMessage: (data: unknown, ports: MessagePort[]) => {
          onGreeting();
          if (current) void workerListeners.get("message")?.({ data, ports });
        },
      },
      ready: Promise.resolve({ scope: SCOPE }),
      addEventListener: (_type: string, listener: Listener) =>
        pageListeners.add(listener),
      startMessages: () => undefined,
    },
  });
  /** Resolves once the event the browser would keep the worker for has ended. */
  const finished: Promise<unknown>[] = [];
  const fetchMedia = async (
    url: string,
    range?: string,
    clientId = page.id,
  ) => {
    let response: Promise<Response> | undefined;
    workerListeners.get("fetch")?.({
      clientId,
      request: {
        url,
        method: "GET",
        mode: "no-cors",
        headers: new Headers(range ? { range } : {}),
      },
      respondWith: (value: Promise<Response>) => {
        response = value;
      },
      waitUntil: (work: Promise<unknown>) => finished.push(work),
    });
    const answered = await response;
    if (!answered) throw new Error("The worker left this to the network");
    return answered;
  };
  return Object.assign(fetchMedia, { finished });
}

const bodyOf = async (response: Response) =>
  Buffer.from(await response.arrayBuffer());

describe("relayed media through the service worker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // The page listens once per module, so one worker serves every case here.
  it("plays a share's video by range, reading only what the player asks", async () => {
    const { requests } = stubRelay(({ headers }) =>
      rangeAnswer(file, "video/mp4", headers?.Range),
    );
    const fetchMedia = installWorker();
    const { url, release } = await openPublicSharePlayer(location, "a b.mp4");
    expect(url).toMatch(
      /^https:\/\/viewer\.test\/remote\/__ya-page-media\/[^/]+\/a%20b\.mp4$/,
    );
    expect(requests).toHaveLength(1);

    // An open-ended request gets one piece, and the first is not read twice.
    const opening = await fetchMedia(url, "bytes=0-");
    expect(opening.status).toBe(206);
    expect(opening.headers.get("content-range")).toBe(
      `bytes 0-${CHUNK - 1}/${file.length}`,
    );
    expect(opening.headers.get("content-length")).toBe(String(CHUNK));
    expect(opening.headers.get("content-type")).toBe("video/mp4");
    expect((await bodyOf(opening)).equals(file.subarray(0, CHUNK))).toBe(true);
    expect(requests).toHaveLength(1);

    const seek = await fetchMedia(url, `bytes=${2 * CHUNK}-`);
    expect(seek.headers.get("content-range")).toBe(
      `bytes ${2 * CHUNK}-${2 * CHUNK + 4}/${file.length}`,
    );
    expect((await bodyOf(seek)).equals(file.subarray(2 * CHUNK))).toBe(true);
    expect(requests).toHaveLength(2);

    // Safari insists on exactly the range it named, however long.
    const exact = await fetchMedia(url, `bytes=1-${2 * CHUNK}`);
    expect(exact.headers.get("content-length")).toBe(String(2 * CHUNK));
    expect((await bodyOf(exact)).equals(file.subarray(1, 2 * CHUNK + 1))).toBe(
      true,
    );
    const tail = await fetchMedia(url, "bytes=-3");
    expect((await bodyOf(tail)).equals(file.subarray(-3))).toBe(true);

    // "Save video as" asks for it all, and may come from no page.
    const whole = await fetchMedia(url, undefined, "");
    expect(whole.status).toBe(200);
    expect((await bodyOf(whole)).equals(file)).toBe(true);

    const beyond = await fetchMedia(url, `bytes=${file.length}-`);
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe(`bytes */${file.length}`);

    release();
    expect((await fetchMedia(url, "bytes=0-")).status).toBe(404);
    await Promise.all(fetchMedia.finished);
  });

  const piece = {
    type: "piece",
    bytes: new Uint8Array([1, 2, 3]),
    start: 0,
    total: 9,
    contentType: "video/mp4",
  };
  const mediaUrl = `${SCOPE}__ya-page-media/some-id/a.mp4`;
  const fetchFrom = (reply: unknown) => {
    const other = scriptedPage("other", { type: "claimed" }, reply);
    const fetchMedia = installWorker({ otherPages: [other] });
    return {
      fetchMedia,
      response: fetchMedia(mediaUrl, "bytes=0-", "other"),
    };
  };

  it("serves no type that could run as a page of this origin", async () => {
    for (const contentType of [
      "video/mp4+xml",
      "audio/x+xml",
      "image/svg+xml",
      "text/html",
      "video/mp4\u0130",
      "video/",
      ["video/mp4"],
      undefined,
    ]) {
      const { fetchMedia, response } = fetchFrom({ ...piece, contentType });
      expect((await response).status, String(contentType)).toBe(415);
      await Promise.all(fetchMedia.finished);
    }

    const served = await fetchFrom({
      ...piece,
      contentType: "Video/MP4; codecs=avc1",
    }).response;
    expect(served.headers.get("content-type")).toBe("video/mp4");
    const refused = await fetchFrom({ type: "gone" }).response;
    for (const { headers } of [served, refused]) {
      expect(headers.get("content-security-policy")).toBe(
        "sandbox; default-src 'none'; script-src 'none'; object-src 'none'",
      );
      expect(headers.get("referrer-policy")).toBe("no-referrer");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("answers 502 to a reply it cannot use, and lets the event end", async () => {
    for (const reply of [
      { ...piece, bytes: new Uint8Array() },
      { ...piece, bytes: undefined },
      { ...piece, start: 1 },
      { ...piece, total: 2 },
      { type: "error", message: "The share ended" },
      // Not a header value: building the response itself throws.
      { type: "unsatisfiable", total: "\u0130" },
      null,
    ]) {
      const { fetchMedia, response } = fetchFrom(reply);
      expect((await response).status, JSON.stringify(reply)).toBe(502);
      await Promise.all(fetchMedia.finished);
    }
  });

  it("finds the page playing it among tabs that do not listen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const silent = scriptedPage("silent");
    const fetchMedia = installWorker({ otherPages: [silent] });
    const unclaimed = fetchMedia(mediaUrl, "bytes=0-", "");
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await unclaimed).status).toBe(404);

    // A page that has claimed it gets the time a slow relay needs.
    let answer: ((reply: unknown) => void) | undefined;
    const slow: WorkerPage = {
      id: "slow",
      postMessage: (_data, [port]) => {
        port?.postMessage({ type: "claimed" });
        answer = (reply) => port?.postMessage(reply);
      },
    };
    const slowFetch = installWorker({ otherPages: [silent, slow] });
    const claimed = slowFetch(mediaUrl, "bytes=0-", "");
    // Port messages arrive in real time, before the clock here moves.
    await new Promise((done) => setImmediate(() => setImmediate(done)));
    await vi.advanceTimersByTimeAsync(60_000);
    answer?.(piece);
    expect((await claimed).status).toBe(206);
  });

  it("claims media before reading it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    stubRelay(async ({ headers }) => {
      if (!headers?.Range?.startsWith("bytes=0-")) await held;
      return rangeAnswer(file, "video/mp4", headers?.Range);
    });
    installWorker();
    const listeners: Listener[] = [];
    const addEventListener = vi.spyOn(
      navigator.serviceWorker,
      "addEventListener",
    );
    addEventListener.mockImplementation((_type: string, listener: unknown) => {
      listeners.push(listener as Listener);
    });
    vi.resetModules();
    const fresh = await import("../lib/publicShareMedia");
    const { url } = await fresh.openPublicSharePlayer(location, "a.mp4");
    const { port1, port2 } = new MessageChannel();
    const replies: string[] = [];
    port1.onmessage = ({ data }) => replies.push(data.type);
    const id = new URL(url).pathname.split("/").at(-2);
    for (const listener of listeners)
      listener({
        data: { type: "media-read", id, start: CHUNK },
        ports: [port2],
      });
    await vi.waitFor(() => expect(replies).toEqual(["claimed"]));
    release();
    await vi.waitFor(() => expect(replies).toEqual(["claimed", "piece"]));
    port1.close();
  });

  it("keeps nothing for a viewer closed while the worker was asked", async () => {
    stubRelay(({ headers }) => rangeAnswer(file, "video/mp4", headers?.Range));
    const controller = new AbortController();
    const remove = vi.spyOn(Map.prototype, "delete");
    const add = vi.spyOn(Map.prototype, "set");
    installWorker({ onGreeting: () => controller.abort() });
    await expect(
      openPublicSharePlayer(location, "a.mp4", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    const isMedia = (value: unknown) =>
      typeof value === "object" && value !== null && "read" in value;
    const ids = add.mock.calls
      .filter(([, value]) => isMedia(value))
      .map(([id]) => id);
    expect(ids).toHaveLength(1);
    expect(remove).toHaveBeenCalledWith(ids[0]);
  });

  describe("without a worker that can", () => {
    const objectUrls: Blob[] = [];
    const revoked = vi.fn();
    function trackObjectUrls() {
      objectUrls.length = 0;
      class TrackedURL extends URL {
        static override createObjectURL = (blob: Blob) => {
          objectUrls.push(blob);
          return "blob:player";
        };
        static override revokeObjectURL = revoked;
      }
      vi.stubGlobal("URL", TrackedURL);
    }
    it("plays the file from memory once all of it has arrived", async () => {
      stubRelay(({ headers }) =>
        rangeAnswer(file, "video/mp4", headers?.Range),
      );
      trackObjectUrls();
      const { url, release } = await openPublicSharePlayer(location, "a.mp4");
      expect(url).toBe("blob:player");
      expect(objectUrls[0]).toMatchObject({
        size: file.length,
        type: "video/mp4",
      });
      release();
      expect(revoked).toHaveBeenCalledWith("blob:player");
    });

    it("gives an object URL no type that could run as a page", async () => {
      stubRelay(({ headers }) =>
        rangeAnswer(file, "video/mp4+xml", headers?.Range),
      );
      trackObjectUrls();
      installWorker();
      const { url } = await openPublicSharePlayer(location, "a.mp4");
      expect(url).toBe("blob:player");
      expect(objectUrls[0]?.type).toBe("application/octet-stream");
    });

    it("does not wait for an older worker to answer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      stubRelay(({ headers }) =>
        rangeAnswer(file, "video/mp4", headers?.Range),
      );
      trackObjectUrls();
      installWorker({ current: false });
      const opened = openPublicSharePlayer(location, "a.mp4");
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await opened).url).toBe("blob:player");
    });

    it("says why the share refused the file", async () => {
      stubRelay(() => ({
        status: 404,
        headers: { "content-type": "application/json" },
        body: { error: "File not found" } as never,
      }));
      await expect(openPublicSharePlayer(location, "a.mp4")).rejects.toThrow(
        "File not found",
      );
    });
  });
});
