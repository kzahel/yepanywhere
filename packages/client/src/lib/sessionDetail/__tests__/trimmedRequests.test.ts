import {
  encodeCapabilityIds,
  type RelayRequest,
  SERVER_CAPABILITIES,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetDeveloperModeForTest } from "../../../hooks/useDeveloperMode";
import {
  ensureVersionInfo,
  refreshVersionInfo,
} from "../../../hooks/useVersion";
import { setConversationViewPreference } from "../../../hooks/useConversationView";
import {
  asClientSummarySourceKey,
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
} from "../../clientSummaryStore";
import { resetClientQueryControllerForTests } from "../../clientQueryController";
import { RelayProtocol } from "../../connection/RelayProtocol";
import {
  getSourceRuntimeRegistry,
  resetSourceRuntimeRegistryForTests,
} from "../../sourceRuntime";
import { UI_KEYS } from "../../storageKeys";
import { FakeSourceTransport, type SourceTransport } from "../../transport";
import { NativeSourceTransport } from "../../transport/NativeSourceTransport";
import { NativeTransportFixture } from "../../transport/__tests__/nativeTransportFixture";
import { resetVersionQueryForTests } from "../../versionQuery";
import {
  toolCall,
  toolResult,
  trimWindow,
} from "../__fixtures__/trimmingServer";
import { createConversationDetailView } from "../conversationDetailView";
import { selectSessionDetailMessages } from "../selectors";
import { createSessionDetailCoordinator } from "../sessionDetailCoordinator";

const HOST_A = asClientSummarySourceKey("host:a");
const HOST_B = asClientSummarySourceKey("host:b");
const WINDOW = { projectId: "p", sessionId: "s", tailCompactions: 2 };
const TRIMMED_REQUEST =
  "/projects/p/sessions/s?tailCompactions=2&view=conversation";
const FULL_REQUEST = "/projects/p/sessions/s?tailCompactions=2";
const ROWS = [toolCall("a", 1), toolResult("a", 2)];

/** What a server without the feature answers. */
const unsupported = () => ({
  ...SUPPORTED,
  capabilityBits: encodeCapabilityIds([]),
});
/** A version answer as servers send it now: a bit, not a name. */
const SUPPORTED = {
  current: "0.15.2",
  capabilityEncoding: 1,
  capabilityBits: encodeCapabilityIds([
    SERVER_CAPABILITIES.condensedSessionDetail.id,
  ]),
};
const DETAIL = {
  session: { id: "s", projectId: "p", provider: "claude" },
  messages: trimWindow(ROWS),
  ownership: { owner: "none" },
  view: "conversation",
};

async function flush(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function setFlag(enabled: boolean): void {
  const key = UI_KEYS.trimmedConversationLoading;
  localStorage.setItem(key, String(enabled));
  window.dispatchEvent(new StorageEvent("storage", { key }));
}

function forgetVersions(): void {
  resetVersionQueryForTests();
  resetClientQueryControllerForTests();
}

/** A host whose version answer waits for the test. */
function host(sourceKey: typeof HOST_A) {
  const paths: string[] = [];
  const versionRequests: string[] = [];
  /** When set, refuses the hydration under way: an older server's 404. */
  const hydration = {
    fail: undefined as ((status?: number) => void) | undefined,
  };
  let answerVersion!: (value: unknown) => void;
  let version = new Promise((resolve) => {
    answerVersion = resolve;
  });
  /** Another server now answers at this address. */
  const replaceServer = (value: unknown) => {
    version = Promise.resolve(value);
  };
  getSourceRuntimeRegistry().registerSourceTransport(sourceKey, {
    kind: "custom",
    createTransport: () =>
      new FakeSourceTransport({
        fetch: (async (path: string) => {
          if (path.startsWith("/version")) {
            versionRequests.push(path);
            return version;
          }
          paths.push(path);
          if (path.endsWith("/messages/hydrate")) {
            const status = await new Promise<number>((resolve) => {
              hydration.fail = (refusal = 404) => resolve(refusal);
            });
            throw Object.assign(new Error("Refused"), { status });
          }
          return DETAIL;
        }) as never,
      }),
  });
  return { paths, versionRequests, hydration, answerVersion, replaceServer };
}

function open(sourceKey: typeof HOST_A) {
  const detail = createSessionDetailCoordinator({
    entryKey: { sourceKey, projectId: "p", sessionId: "s" },
    runtime: getSourceRuntimeRegistry().getOrCreateSourceRuntime(sourceKey),
    detailView: createConversationDetailView(sourceKey),
  });
  return { detail, release: detail.retain() };
}

describe("trimmed requests on the wire", () => {
  beforeEach(() => {
    localStorage.clear();
    setConversationViewPreference(true);
    setFlag(true);
    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_A);
  });

  afterEach(() => {
    setConversationViewPreference(true);
    forgetVersions();
    resetSourceRuntimeRegistryForTests();
    getSourceRuntimeRegistry().setCurrentSourceKey(
      LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
    );
    localStorage.clear();
    __resetDeveloperModeForTest();
  });

  it("reads the encoded bit before deciding what the first window asks for", async () => {
    for (const [version, expected] of [
      [SUPPORTED, TRIMMED_REQUEST],
      [unsupported(), FULL_REQUEST],
    ] as const) {
      forgetVersions();
      resetSourceRuntimeRegistryForTests();
      const a = host(HOST_A);
      const { detail, release } = open(HOST_A);
      const load = detail.loadDetail(WINDOW);
      await flush();
      expect(a.paths).toEqual([]);
      a.answerVersion(version);
      await load;
      expect(a.paths).toEqual([expected]);
      release();
    }
  });

  it("keeps a deferred request on the host that answered, or drops it", async () => {
    const a = host(HOST_A);
    const b = host(HOST_B);
    const kept = open(HOST_A);
    const left = open(HOST_A);
    const keptLoad = kept.detail.loadDetail(WINDOW);
    const leftLoad = left.detail.loadDetail(WINDOW);
    await flush();

    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_B);
    left.release();
    a.answerVersion(SUPPORTED);

    await expect(leftLoad).rejects.toMatchObject({ name: "AbortError" });
    await keptLoad;
    expect(a.paths).toEqual([TRIMMED_REQUEST]);
    expect(b.paths).toEqual([]);
    kept.release();
  });

  it("asks each host for its own version, whichever is selected", async () => {
    const a = host(HOST_A);
    const b = host(HOST_B);
    const { detail, release } = open(HOST_A);
    const load = detail.loadDetail(WINDOW);
    // Selected before the queued version request is sent.
    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_B);
    b.answerVersion(SUPPORTED);
    a.answerVersion(unsupported());
    await load;
    expect([a.versionRequests.length, b.versionRequests.length]).toEqual([
      1, 0,
    ]);
    expect([a.paths, b.paths]).toEqual([[FULL_REQUEST], []]);
    release();
  });

  it.each([true, false])(
    "reads from its own host, whichever is selected (Conversation View: %s)",
    async (hidesBodies) => {
      setFlag(false);
      setConversationViewPreference(hidesBodies);
      const a = host(HOST_A);
      const b = host(HOST_B);
      const { detail, release } = open(HOST_A);
      getSourceRuntimeRegistry().setCurrentSourceKey(HOST_B);
      await detail.loadDetail(WINDOW);
      await detail.loadFullDetail({
        projectId: "p",
        sessionId: "s",
        afterMessageId: "last",
      });
      expect(a.paths).toEqual([
        FULL_REQUEST,
        "/projects/p/sessions/s?afterMessageId=last",
      ]);
      expect(b.paths).toEqual([]);
      release();
    },
  );

  it("trims by a host's own version even if it was read before opting in", async () => {
    setFlag(false);
    const a = host(HOST_A);
    const b = host(HOST_B);
    const answer = ensureVersionInfo(HOST_A);
    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_B);
    b.answerVersion(SUPPORTED);
    a.answerVersion(unsupported());
    await answer;
    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_A);
    setFlag(true);
    const { detail, release } = open(HOST_A);
    await detail.loadDetail(WINDOW);
    expect([a.versionRequests, b.versionRequests]).toEqual([["/version"], []]);
    expect([a.paths, b.paths]).toEqual([[FULL_REQUEST], []]);
    release();
  });

  it("recovers from the host that trimmed, whichever is selected", async () => {
    const a = host(HOST_A);
    const b = host(HOST_B);
    a.answerVersion(SUPPORTED);
    const { detail, release } = open(HOST_A);
    detail.applyInitialLoad(await detail.loadDetail(WINDOW));
    detail.onFullWindowNeeded(async () => {
      detail.applyFullTailReconciliation(await detail.loadDetail(WINDOW));
    });
    const pending = detail.hydration.hydrate(["a-result"]);
    await flush();
    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_B);
    a.hydration.fail?.();
    expect(await pending).toBe(false);
    await flush();
    expect(a.paths).toEqual([
      TRIMMED_REQUEST,
      "/projects/p/sessions/s/messages/hydrate",
      FULL_REQUEST,
    ]);
    expect(b.paths).toEqual([]);
    release();
    detail.deleteEntry();
  });

  it.each([
    // An older server refuses a view-only user every session POST.
    ["reloads in full where the server was downgraded", unsupported(), "idle"],
    ["offers a retry where the server still hydrates", SUPPORTED, "error"],
  ] as const)("after a 403, %s", async (_, version, status) => {
    const a = host(HOST_A);
    const b = host(HOST_B);
    a.answerVersion(SUPPORTED);
    b.answerVersion(version === SUPPORTED ? unsupported() : SUPPORTED);
    const { detail, release } = open(HOST_A);
    detail.applyInitialLoad(await detail.loadDetail(WINDOW));
    detail.onFullWindowNeeded(async () => {
      detail.applyFullTailReconciliation(await detail.loadDetail(WINDOW));
    });
    const pending = detail.hydration.hydrate(["a-result"]);
    await flush();
    getSourceRuntimeRegistry().setCurrentSourceKey(HOST_B);
    a.replaceServer(version);
    a.hydration.fail?.(403);
    expect(await pending).toBe(false);
    await flush();
    expect(detail.hydration.statusOf(["a-result"])).toBe(status);
    expect(a.paths).toEqual([
      TRIMMED_REQUEST,
      "/projects/p/sessions/s/messages/hydrate",
      ...(status === "idle" ? [FULL_REQUEST] : []),
    ]);
    expect([a.versionRequests.length, b.versionRequests.length]).toEqual([
      2, 0,
    ]);
    release();
    detail.deleteEntry();
  });

  it("does not settle a 403 with a version asked for before the downgrade", async () => {
    const a = host(HOST_A);
    a.answerVersion(SUPPORTED);
    const { detail, release } = open(HOST_A);
    detail.applyInitialLoad(await detail.loadDetail(WINDOW));
    const reload = vi.fn(async () => {});
    detail.onFullWindowNeeded(reload);
    let answerOld!: (value: unknown) => void;
    a.replaceServer(
      new Promise((resolve) => {
        answerOld = resolve;
      }),
    );
    const underWay = refreshVersionInfo(HOST_A);
    await flush();
    const pending = detail.hydration.hydrate(["a-result"]);
    await flush();
    a.replaceServer(unsupported());
    a.hydration.fail?.(403);
    await flush();
    answerOld(SUPPORTED);
    await underWay;
    expect(await pending).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    release();
    detail.deleteEntry();
  });

  it("stops waiting as soon as the reader turns trimming off", async () => {
    for (const [turnOff, turnOn] of [
      [() => setFlag(false), () => setFlag(true)],
      [
        () => setConversationViewPreference(false),
        () => setConversationViewPreference(true),
      ],
    ] as const) {
      resetSourceRuntimeRegistryForTests();
      const a = host(HOST_A);
      const { detail, release } = open(HOST_A);
      const load = detail.loadDetail(WINDOW);
      await flush();
      turnOff();
      await load;
      expect(a.paths).toEqual([FULL_REQUEST]);
      a.answerVersion(SUPPORTED);
      release();
      turnOn();
      await flush();
      forgetVersions();
    }
  });

  /** Both ends of a real framed connection to a server without the route. */
  const relay = (): SourceTransport => {
    const protocol = new RelayProtocol({
      sendMessage: (message) => {
        const { id } = message as RelayRequest;
        queueMicrotask(() =>
          protocol.routeMessage({
            type: "response",
            id,
            status: 404,
            body: { error: "Not found" },
          }),
        );
      },
      sendUploadChunk: async () => undefined,
      ensureConnected: async () => undefined,
      isConnected: () => true,
      supportsStreamedResponses: true,
    });
    return new FakeSourceTransport({
      kind: "secure",
      fetch: (path, init) => protocol.fetch(path, init),
    });
  };
  const native = (): SourceTransport => {
    const channel = new NativeTransportFixture(true, "CONNECTED", true);
    channel.handler = () => ({
      status: 404,
      headers: { "content-type": "application/json" },
      body: { error: "Not found" },
    });
    return new NativeSourceTransport(channel.channel);
  };

  it.each([
    ["relay", relay],
    ["native", native],
  ])("reloads in full when %s answers 404 for hydration", async (_, create) => {
    getSourceRuntimeRegistry().registerSourceTransport(HOST_A, {
      kind: "custom",
      createTransport: create,
    });
    const { detail, release } = open(HOST_A);
    detail.applyInitialLoad(DETAIL as never);
    const reload = vi.fn(async () => {});
    detail.onFullWindowNeeded(reload);
    expect(await detail.hydration.hydrate(["a-result"])).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(detail.hydration.statusOf(["a-result"])).toBe("idle");
    expect(detail.readSelected(selectSessionDetailMessages)).toHaveLength(2);
    release();
  });
});
