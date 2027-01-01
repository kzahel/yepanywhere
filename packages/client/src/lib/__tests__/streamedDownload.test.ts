import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadBlob } from "../imageActions";
import { saveStreamedDownload } from "../streamedDownload";

vi.mock("../imageActions", () => ({ downloadBlob: vi.fn() }));

const postMessage = vi.fn();
const ports: MessagePort[] = [];
let workerPort: MessagePort | undefined;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setInterval", "setTimeout", "clearInterval", "clearTimeout"],
  });
  // jsdom has no MessageChannel of its own; keep the page's end to inspect.
  const Channel = MessageChannel;
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1: MessagePort;
      port2: MessagePort;
      constructor() {
        const channel = new Channel();
        vi.spyOn(channel.port1, "close");
        ports.push(channel.port1);
        this.port1 = channel.port1;
        this.port2 = channel.port2;
      }
    },
  );
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: { postMessage },
      ready: Promise.resolve({ scope: "https://app.test/" }),
    },
  });
  postMessage.mockImplementation((_message, [port]: MessagePort[] = []) => {
    workerPort ??= port;
  });
});

afterEach(() => {
  workerPort?.close();
  workerPort = undefined;
  ports.length = 0;
  postMessage.mockReset();
  vi.mocked(downloadBlob).mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function download() {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.close();
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return {
    cancel,
    saved: saveStreamedDownload(new Response(body), "movie.mp4"),
  };
}

function expectSettled() {
  expect(vi.getTimerCount()).toBe(0);
  expect(ports[0]?.close).toHaveBeenCalled();
  expect(document.querySelector("iframe")).toBeNull();
}

it.each([
  [
    "refuses the message",
    () =>
      postMessage.mockImplementation(() => {
        throw new DOMException("Gone", "InvalidStateError");
      }),
  ],
  ["never answers", () => {}],
])("saves a Blob when the worker %s", async (_name, breakWorker) => {
  breakWorker();
  const { saved } = download();
  await vi.advanceTimersByTimeAsync(5_000);
  await saved;
  expect(vi.mocked(downloadBlob).mock.calls[0]?.[0].size).toBe(2);
  expect(downloadBlob).toHaveBeenCalledTimes(1);
  expectSettled();
});

it("fails, and cancels the transfer, when a registered worker goes away", async () => {
  const { cancel, saved } = download();
  const failed = expect(saved).rejects.toThrow("Gone");
  await vi.waitFor(() => expect(workerPort).toBeDefined());
  workerPort?.postMessage({ type: "registered" });
  await vi.waitFor(() =>
    expect(document.querySelector("iframe")?.src).toContain("/__ya-download/"),
  );
  postMessage.mockImplementation(() => {
    throw new DOMException("Gone", "InvalidStateError");
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(downloadBlob).not.toHaveBeenCalled();
  expectSettled();
});
