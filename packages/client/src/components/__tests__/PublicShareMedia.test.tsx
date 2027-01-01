// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type PublicShareContextValue,
  PublicShareProvider,
} from "../../contexts/PublicShareContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import { rangeAnswer, stubRelay } from "../../lib/__tests__/relayFileServer";
import { InnerHtml } from "../ui/InnerHtml";
import { LocalMediaModal, useLocalResourceClick } from "../LocalMediaModal";
import { useLocalMediaInlinePreviews } from "../localMediaInlinePreviews";

const VIDEO = "/scratch/captures/run.mp4";
const relayShare: PublicShareContextValue = {
  projectId: toUrlProjectId("/repo"),
  relayUrl: "wss://relay.example/ws",
  relayUsername: "host",
  secret: "secret",
  viewerId: "viewer-1",
  outsideMedia: true,
};
const directShare = { ...relayShare, relayUsername: "", relayUrl: "" };
const fileRoute = `/public-api/shares/secret/files/raw?path=${encodeURIComponent(VIDEO)}&viewerId=viewer-1`;
const clip = new TextEncoder().encode("clip");

function Transcript({ html }: { html: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useLocalMediaInlinePreviews(rootRef);
  const { handleClick, modal, closeModal } = useLocalResourceClick();
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: mirrors a transcript's delegated clicks
    // biome-ignore lint/a11y/useKeyWithClickEvents: the links stay keyboard reachable
    <div ref={rootRef} onClick={handleClick}>
      <InnerHtml trustedHtml={html} />
      {modal && <LocalMediaModal {...modal} onClose={closeModal} />}
    </div>
  );
}

const videoLink = (path: string) =>
  `<span class="local-media-link-group"><button type="button" class="local-media-inline-toggle" data-media-path="${path}" data-media-type="video" data-expanded="true">-</button><a class="local-media-link" href="/api/local-image?path=${encodeURIComponent(path)}" data-media-type="video" data-ya-resource="local-media" data-ya-path="${path}" data-ya-media-type="video">${path}</a></span><span class="local-media-inline-preview" data-media-path="${path}" data-media-type="video" data-expanded="true"></span>`;

function show(share: PublicShareContextValue | null, html = videoLink(VIDEO)) {
  const content = <Transcript html={html} />;
  return render(
    <I18nProvider>
      <ToastProvider>
        {share ? (
          <PublicShareProvider value={share}>{content}</PublicShareProvider>
        ) : (
          content
        )}
      </ToastProvider>
    </I18nProvider>,
  );
}

/** The links a click on Download hands to the browser. */
function trackDownloads() {
  const saved: { href: string; name: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ href: this.getAttribute("href") ?? "", name: this.download });
  });
  return saved;
}

function stubServer() {
  const fetchMock = vi.fn(async () => new Response("", { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  URL.createObjectURL = vi.fn(() => "blob:clip");
  URL.revokeObjectURL = vi.fn();
  return fetchMock;
}

describe("media in a public share", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("plays and saves a linked video through the relay", async () => {
    const fetchMock = stubServer();
    const saved = trackDownloads();
    const { requests } = stubRelay(({ headers }) =>
      rangeAnswer(clip, "video/mp4", headers?.Range),
    );
    show(relayShare);
    fireEvent.click(screen.getByRole("link", { name: VIDEO }));
    await waitFor(() =>
      expect(document.querySelector("video")?.getAttribute("src")).toBe(
        "blob:clip",
      ),
    );
    expect(requests.map(({ path }) => path)).toEqual([
      `${fileRoute}&download=true`,
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Download run.mp4" }));
    await waitFor(() =>
      expect(saved).toEqual([{ href: "blob:clip", name: "run.mp4" }]),
    );
    // None of it asks this origin, which may be a static host.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the server's reason when the share refuses the video", async () => {
    stubServer();
    stubRelay(() => ({
      status: 413,
      headers: { "content-type": "application/json" },
      body: { error: "Response exceeds the relay limit" } as never,
    }));
    show(relayShare);
    fireEvent.click(screen.getByRole("link", { name: VIDEO }));
    expect(
      await screen.findByText("Response exceeds the relay limit"),
    ).toBeTruthy();
  });

  it("reads none of a transcript's linked videos until one is expanded", async () => {
    stubServer();
    const { requests } = stubRelay(({ headers }) =>
      rangeAnswer(clip, "video/mp4", headers?.Range),
    );
    const paths = Array.from({ length: 76 }, (_, i) => `/scratch/${i}.mp4`);
    show(relayShare, paths.map(videoLink).join(""));
    const toggles = screen.getAllByRole("button", { name: "Expand video" });
    expect(toggles).toHaveLength(76);
    expect(requests).toHaveLength(0);

    fireEvent.click(toggles[3]!);
    await waitFor(() =>
      expect(document.querySelectorAll("video")).toHaveLength(1),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toContain(encodeURIComponent("/scratch/3.mp4"));
  });

  it("gives the browser the share's own URLs when there is no relay", () => {
    stubServer();
    const saved = trackDownloads();
    show(directShare);
    fireEvent.click(screen.getByRole("link", { name: VIDEO }));
    expect(document.querySelector("video")?.getAttribute("src")).toBe(
      fileRoute,
    );
    fireEvent.click(screen.getByRole("button", { name: "Download run.mp4" }));
    expect(saved).toEqual([
      { href: `${fileRoute}&download=true`, name: "run.mp4" },
    ]);
  });

  it("saves audio from the viewer's header", () => {
    stubServer();
    const saved = trackDownloads();
    const audio = "/scratch/captures/run.wav";
    show(directShare, videoLink(audio).replaceAll('"video"', '"audio"'));
    fireEvent.click(screen.getByRole("link", { name: audio }));
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(saved).toEqual([
      {
        href: `${fileRoute.replace("run.mp4", "run.wav")}&download=true`,
        name: "run.wav",
      },
    ]);
  });

  it("offers the download in an ordinary session too", () => {
    stubServer();
    const saved = trackDownloads();
    show(null);
    fireEvent.click(screen.getByRole("link", { name: VIDEO }));
    const url = `/api/local-image?path=${encodeURIComponent(VIDEO)}`;
    expect(document.querySelector("video")?.getAttribute("src")).toBe(url);
    fireEvent.click(screen.getByRole("button", { name: "Download run.mp4" }));
    expect(saved).toEqual([{ href: url, name: "run.mp4" }]);
  });
});
