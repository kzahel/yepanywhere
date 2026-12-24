// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { GitBlameResult, RelayRequest } from "@yep-anywhere/shared";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { I18nProvider } from "../i18n";
import {
  getCurrentClientSummarySourceKey,
  resetClientSummaryStoreForTests,
} from "../lib/clientSummaryStore";
import { RelayProtocol } from "../lib/connection/RelayProtocol";
import {
  getSourceRuntimeRegistry,
  resetSourceRuntimeRegistryForTests,
} from "../lib/sourceRuntime";
import type { SourceTransport } from "../lib/transport";
import { BlameView } from "./BlameView";
import { ReviewSubmitModal } from "./ReviewSubmitModal";
import { assignBlameAuthorColorSlots } from "./blamePresentation";

vi.mock("./blamePresentation", async (original) => {
  const actual = await original<typeof import("./blamePresentation")>();
  return {
    ...actual,
    assignBlameAuthorColorSlots: vi.fn(actual.assignBlameAuthorColorSlots),
  };
});

const t = (key: string) => key;

function blameOf(path: string): GitBlameResult {
  return {
    path,
    rev: "HEAD",
    truncated: false,
    lines: [
      {
        line: 1,
        sha: "b".repeat(40),
        shortSha: "bbbbbbb",
        author: `author of ${path}`,
        authorTime: "2026-07-26T00:00:00Z",
        summary: "init",
        content: `contents of ${path}`,
        uncommitted: false,
      },
    ],
  };
}

function fileOf(path: string) {
  return {
    metadata: { path, size: 1, mimeType: "text/typescript", isText: true },
    content: `contents of ${path}`,
    rawUrl: `/raw/${path}`,
  };
}

/**
 * Real endpoint wrappers over a real {@link RelayProtocol}; only its socket is
 * replaced, so each reply arrives when the test sends it.
 */
describe("source reads whose view has gone", () => {
  let protocol: RelayProtocol;
  let requests: RelayRequest[];
  let cancelled: string[];
  /** Every read a view started, by path, so its caller can be seen to settle. */
  let reads: { path: string; result: Promise<unknown> }[];

  const requestFor = (fragment: string) => {
    const request = requests.find(({ path }) => path.includes(fragment));
    if (!request) throw new Error(`No request for ${fragment}`);
    return request;
  };
  const reply = (id: string, body: unknown) =>
    protocol.routeMessage({ type: "response", id, status: 200, body });
  const pendingPaths = () =>
    [...protocol.pendingRequests.values()].map(({ path }) => path ?? "");
  const callerOf = (fragment: string) =>
    reads.find(({ path }) => path.includes(fragment))?.result;

  beforeEach(async () => {
    requests = [];
    cancelled = [];
    reads = [];
    protocol = new RelayProtocol({
      sendMessage: (message) => {
        if (message.type === "request") requests.push(message);
        if (message.type === "request_cancel") cancelled.push(message.id);
      },
      sendUploadChunk: async () => undefined,
      ensureConnected: async () => undefined,
      isConnected: () => true,
      supportsStreamedResponses: true,
    });
    getSourceRuntimeRegistry().registerSourceTransport(
      getCurrentClientSummarySourceKey(),
      {
        kind: "custom",
        createTransport: () =>
          ({
            fetch: (path: string, init?: RequestInit) => {
              const result = protocol.fetch(path, init);
              result.catch(() => undefined);
              reads.push({ path, result });
              return result;
            },
            dispose: () => protocol.close(),
          }) as unknown as SourceTransport,
      },
    );
    // Establishes `request_cancel` support for this connection.
    const version = protocol.fetch("/version?fresh=1");
    await waitFor(() => expect(requests).toHaveLength(1));
    reply(requests[0]!.id, { current: "0.15.2" });
    await version;
  });

  afterEach(() => {
    cleanup();
    resetSourceRuntimeRegistryForTests();
    resetClientSummaryStoreForTests();
    vi.restoreAllMocks();
    vi.mocked(assignBlameAuthorColorSlots).mockClear();
  });

  const blameView = (path: string) => (
    <MemoryRouter>
      <BlameView projectId="p1" path={path} t={t} />
    </MemoryRouter>
  );
  const derivedFrom = (path: string) =>
    vi
      .mocked(assignBlameAuthorColorSlots)
      .mock.calls.filter(([lines]) =>
        lines.some((line) => line.author === `author of ${path}`),
      );

  it("abandons a delayed file and blame when the path changes", async () => {
    const view = render(blameView("a.ts"));
    await waitFor(() =>
      expect(pendingPaths().filter((path) => path.includes("a.ts"))).toEqual([
        expect.stringContaining("/files?"),
        expect.stringContaining("/git/blame?"),
      ]),
    );
    const staleFile = requestFor("/files?path=a.ts");
    const staleBlame = requestFor("/git/blame?path=a.ts");

    view.rerender(blameView("b.ts"));

    await expect(callerOf("/files?path=a.ts")).rejects.toMatchObject({
      name: "AbortError",
    });
    await expect(callerOf("/git/blame?path=a.ts")).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(pendingPaths().some((path) => path.includes("a.ts"))).toBe(false);
    expect(cancelled).toEqual([staleFile.id, staleBlame.id]);

    await waitFor(() => requestFor("/git/blame?path=b.ts"));
    await act(async () => {
      reply(requestFor("/files?path=b.ts").id, fileOf("b.ts"));
      reply(requestFor("/git/blame?path=b.ts").id, blameOf("b.ts"));
    });
    await waitFor(() => expect(derivedFrom("b.ts")).not.toEqual([]));
    await act(async () => {
      reply(staleFile.id, fileOf("a.ts"));
      reply(staleBlame.id, blameOf("a.ts"));
    });

    expect(screen.getByText("contents of b.ts")).toBeDefined();
    expect(screen.queryByText("contents of a.ts")).toBeNull();
    expect(derivedFrom("a.ts")).toEqual([]);
  });

  it("ignores a reply that lands just before the path changes", async () => {
    const view = render(blameView("a.ts"));
    await waitFor(() => requestFor("/git/blame?path=a.ts"));

    // Too late to cancel: the relay has settled, its caller has not run.
    await act(async () => {
      reply(requestFor("/files?path=a.ts").id, fileOf("a.ts"));
      reply(requestFor("/git/blame?path=a.ts").id, blameOf("a.ts"));
      view.rerender(blameView("b.ts"));
    });
    await expect(callerOf("/git/blame?path=a.ts")).resolves.toBeDefined();

    expect(screen.queryByText("contents of a.ts")).toBeNull();
    expect(derivedFrom("a.ts")).toEqual([]);
  });

  it("abandons an unfinished file and blame on unmount", async () => {
    const view = render(blameView("a.ts"));
    await waitFor(() => requestFor("/git/blame?path=a.ts"));

    view.unmount();

    expect(pendingPaths().some((path) => path.includes("a.ts"))).toBe(false);
    expect(cancelled).toHaveLength(2);
  });

  it("abandons a review preview when its dialog is dismissed", async () => {
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? (
        <ReviewSubmitModal
          projectId="p1"
          recentReviewSessionId={null}
          onClose={() => setOpen(false)}
          onNavigateSession={() => undefined}
          t={t}
        />
      ) : null;
    }
    render(
      <I18nProvider>
        <Host />
      </I18nProvider>,
    );
    await waitFor(() => requestFor("/review/preview"));
    const preview = requestFor("/review/preview");

    fireEvent.click(screen.getByText("modalCancel"));

    await expect(callerOf("/review/preview")).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(pendingPaths()).not.toContain(preview.path);
    expect(cancelled).toContain(preview.id);
  });

  it("keeps the API deadline on a read the view can abandon", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const view = new AbortController();
    const preview = api.previewReview("p1", view.signal);

    // A direct request with its own signal has no other deadline.
    deadline.abort(new DOMException("took too long", "TimeoutError"));

    await expect(preview).rejects.toMatchObject({ name: "TimeoutError" });
    expect(view.signal.aborted).toBe(false);
  });
});
