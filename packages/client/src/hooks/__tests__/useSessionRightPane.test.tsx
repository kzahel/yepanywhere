import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactViewerStatus } from "@yep-anywhere/shared";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { hydrateTrimmedMessages } from "../../lib/sessionDetail/trimmedBodyMerge";
import type { Message } from "../../types";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import {
  invalidateSessionApps,
  SESSION_APPS_KEY_PREFIX,
} from "../../lib/sessionApps";
import { UI_KEYS } from "../../lib/storageKeys";
import { useSessionRightPane } from "../useSessionRightPane";
import { clearCurrentSessionViewer } from "../../lib/sessionViewerController";

const version = vi.hoisted(() => ({ current: "0.15.1" }));
vi.mock("../useVersion", () => ({
  useRetainedVersionInfo: () => version,
}));

const config: ArtifactViewerStatus = {
  port: 4402,
  available: true,
  locked: false,
  defaultLocalOrigin: "http://artifacts.localhost",
  localOrigin: "http://artifacts.localhost",
  vhosts: [{ name: "plan", port: 19432 }],
};
const output = (path: string): Message => ({
  content: [
    { type: "tool_result", content: `Open http://localhost:19432/${path}` },
  ],
});

describe("session right pane lifecycle", () => {
  beforeEach(() => {
    version.current = "0.15.1";
    clearCurrentSessionViewer();
    localStorage.clear();
    invalidateLocalStorageValues();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("offers loaded history without reopening it, then opens fresh output", () => {
    localStorage.setItem(UI_KEYS.sessionRightPane, "true");
    invalidateLocalStorageValues();
    const history = [output("expired")];
    const { result, rerender, unmount } = renderHook(
      ({ messages, active }) =>
        useSessionRightPane("reload", messages, config, active, "reload"),
      { initialProps: { messages: [] as Message[], active: false } },
    );
    rerender({ messages: history, active: true });
    expect(result.current.apps).toHaveLength(1);
    expect(result.current.selected).toBeUndefined();
    act(() => result.current.select(result.current.apps[0]!.url));
    expect(result.current.expanded).toBe(true);
    act(() => result.current.close());
    rerender({ messages: [...history, output("fresh")], active: true });
    expect(result.current.selected?.url).toContain("/fresh");
    act(() => result.current.close());
    unmount();
    const reloaded = renderHook(() =>
      useSessionRightPane("reload", history, config, true, "reload"),
    );
    expect(reloaded.result.current.apps).toHaveLength(1);
    expect(reloaded.result.current.selected).toBeUndefined();
  });
  it("keeps historical output closed when app metadata arrives later", () => {
    localStorage.setItem(UI_KEYS.sessionRightPane, "true");
    invalidateLocalStorageValues();
    const history = [{ ...output("review"), uuid: "historical-app" }];
    const pendingConfig: ArtifactViewerStatus = { ...config, vhosts: [] };
    const { result, rerender } = renderHook(
      ({ messages, config }) =>
        useSessionRightPane(
          "late-metadata",
          messages,
          config,
          true,
          "late-metadata",
        ),
      {
        initialProps: { messages: history, config: pendingConfig },
      },
    );
    expect(result.current.apps).toHaveLength(0);
    rerender({ messages: history, config });
    expect(result.current.apps).toHaveLength(1);
    expect(result.current.selected).toBeUndefined();
    act(() => result.current.select(result.current.apps[0]!.url));
    expect(result.current.expanded).toBe(true);
    act(() => result.current.close());
    rerender({
      messages: [...history, { ...output("review"), uuid: "fresh-app" }],
      config,
    });
    expect(result.current.selected?.url).toContain("/review");
  });
  it("never opens an app that a trimmed page brought, even if hydrated while parked", () => {
    localStorage.setItem(UI_KEYS.sessionRightPane, "true");
    invalidateLocalStorageValues();
    const call = (id: string): Message => ({
      uuid: `${id}-use`,
      type: "assistant",
      content: [
        {
          type: "tool_use",
          id,
          name: "Bash",
          input: { command: `serve ${id}` },
        },
      ],
    });
    const served = (id: string): Message => ({
      uuid: `${id}-result`,
      type: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: `${"log line\n".repeat(100)}Open http://localhost:19432/${id}`,
        },
      ],
    });
    const older = [call("old"), served("old")];
    const trimmed = [...trimConversationBodies(older).messages];
    expect(isBodyTrimmed(trimmed[1]!)).toBe(true);
    const { result, rerender } = renderHook(
      ({ messages, active }) =>
        useSessionRightPane("parked", messages, config, active, "parked"),
      { initialProps: { messages: [call("now")], active: true } },
    );
    rerender({ messages: [call("now")], active: false });
    rerender({
      messages: [...hydrateTrimmedMessages(trimmed, older), call("now")],
      active: true,
    });
    expect(result.current.apps).toHaveLength(1);
    expect(result.current.selected).toBeUndefined();

    // Output that finishes later is news, trimmed history before it or not.
    rerender({
      messages: [...trimmed, call("now"), served("now")],
      active: true,
    });
    expect(result.current.selected?.url).toContain("/now");
  });
  it("finds the app a trimmed result names, before any hydration", () => {
    const rows = trimConversationBodies([
      {
        uuid: "use",
        type: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t",
            name: "Bash",
            input: { command: "serve" },
          },
        ],
      },
      {
        uuid: "result",
        type: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t",
            content: `${"log line\n".repeat(100)}http://localhost:19432/review`,
          },
        ],
      },
    ] as Message[]).messages;
    const { result } = renderHook(() =>
      useSessionRightPane("named", [...rows], config, true, "named"),
    );
    expect(result.current.apps).toHaveLength(1);
    expect(localStorage.getItem(`${SESSION_APPS_KEY_PREFIX}named`)).toContain(
      "/review",
    );
  });
  it("keeps artifact links without probing a server that predates grant checks", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const url = `${config.localOrigin}/a/old/review.html`;
    const messages: Message[] = [
      { content: [{ type: "tool_result", content: url }] },
    ];
    const { result } = renderHook(() =>
      useSessionRightPane("old", messages, config, true, "old"),
    );
    expect(result.current.apps.at(-1)?.url).toBe(url);
    expect(
      fetch.mock.calls.map(([input]) => String(input)).join(),
    ).not.toContain("/artifacts/grants/");
  });
  it("auto-opens a fresh verified artifact without vhosts and rejects invalid grants", async () => {
    version.current = "0.15.2";
    localStorage.setItem(UI_KEYS.sessionRightPane, "true");
    invalidateLocalStorageValues();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/artifacts/grants/bogus-token")) {
        return new Response(JSON.stringify({ valid: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/artifacts/grants/")) {
        return new Response(JSON.stringify({ valid: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });
    const artifact = (id: string): Message => ({
      uuid: id,
      content: [
        {
          type: "tool_result",
          content: `http://artifacts.localhost/a/${id}/review.html`,
        },
      ],
    });
    const previous = artifact("previous-token");
    const bogus = artifact("bogus-token");
    const latest = artifact("latest-token");
    const { result, rerender } = renderHook(
      ({ messages }) =>
        useSessionRightPane(
          "artifact",
          messages,
          { ...config, vhosts: [] },
          true,
          "artifact",
        ),
      { initialProps: { messages: [previous] } },
    );
    await waitFor(() => expect(result.current.apps).toHaveLength(1));
    expect(result.current.selected).toBeUndefined();
    rerender({ messages: [previous, bogus, latest] });
    await waitFor(() =>
      expect(result.current.selected?.artifactToken).toBe("latest-token"),
    );
    // Bogus token is never associated; dismissing latest does not reopen previous.
    expect(result.current.apps.map((a) => a.artifactToken)).toEqual([
      "previous-token",
      "latest-token",
    ]);
    act(() => result.current.close());
    act(() => result.current.select(result.current.apps[0]!.url));
    await act(() => result.current.kill());
    expect(result.current.apps).toHaveLength(2);
    expect(result.current.selected).toBeUndefined();
    act(() => result.current.select(result.current.apps[0]!.url));
    expect(result.current.selected?.artifactToken).toBe("previous-token");
    act(() => result.current.close());
    act(() => result.current.dismiss(result.current.apps[1]!.announcementId));
    expect(result.current.selected).toBeUndefined();
  });
  it("defaults off, retains selectable links, isolates sessions and honors close", () => {
    const messages = [output("one")];
    const { result, rerender } = renderHook(
      ({ key, messages, active, config }) =>
        useSessionRightPane(key, messages, config, active, key),
      { initialProps: { key: "one", messages, active: true, config } },
    );
    expect(result.current.apps).toHaveLength(1);
    expect(result.current.selected).toBeUndefined();
    act(() => {
      localStorage.setItem(UI_KEYS.sessionRightPane, "true");
      invalidateLocalStorageValues();
    });
    act(() => result.current.select(result.current.apps[0]!.url));
    expect(result.current.expanded).toBe(true);
    act(() => result.current.hide());
    expect(result.current.selected).toBeDefined();
    expect(result.current.expanded).toBe(false);
    act(() => result.current.close());
    rerender({ key: "one", messages: [...messages], active: true, config });
    expect(result.current.selected).toBeUndefined();
    rerender({
      key: "one",
      messages: [...messages, output("two")],
      active: false,
      config,
    });
    expect(result.current.apps).toHaveLength(1);
    rerender({
      key: "one",
      messages: [...messages, output("two")],
      active: true,
      config,
    });
    expect(result.current.selected?.url).toContain("/two");
    rerender({
      key: "one",
      messages,
      active: true,
      config: { ...config, vhosts: [] },
    });
    expect(result.current.apps).toHaveLength(0);
    expect(result.current.selected).toBeUndefined();
    rerender({ key: "other", messages: [], active: true, config });
    expect(result.current.apps).toHaveLength(0);
  });
});

describe("session right pane viewer-activated apps", () => {
  beforeEach(() => {
    localStorage.clear();
    invalidateLocalStorageValues();
    clearCurrentSessionViewer();
  });

  it("makes a play activation the latest App and seeds it on return", () => {
    localStorage.setItem(UI_KEYS.sessionRightPane, "true");
    const messages = [output("one")];
    const { result, rerender } = renderHook(
      ({ key, messages }) =>
        useSessionRightPane(key, messages, config, true, key),
      { initialProps: { key: "play", messages } },
    );
    expect(result.current.apps.at(-1)?.url).toContain("/one");
    const grant = {
      sourceUrl: `${config.localOrigin}/a/tok3n/report.html`,
      url: `${config.localOrigin}/a/tok3n/report.html`,
      label: "report.html",
      artifactToken: "tok3n",
    };
    act(() => result.current.announce(grant.url, grant.label));
    expect(result.current.apps.at(-1)).toMatchObject(grant);
    expect(result.current.apps).toHaveLength(2);
    // The announcing viewer already shows it; the pane must not take it over.
    expect(result.current.selected).toBeUndefined();
    // Announcing the same grant again does not duplicate it.
    act(() => result.current.announce(grant.url, grant.label));
    expect(result.current.apps).toHaveLength(2);
    expect(
      JSON.parse(localStorage.getItem("yep-anywhere-session-apps:play") ?? "{}")
        .latest,
    ).toMatchObject({ url: grant.url, announcementId: `play:${grant.url}` });

    // Leaving and returning re-seeds the play app from storage, so the App
    // action still recalls it after the viewer that started it closed.
    rerender({ key: "elsewhere", messages: [] });
    expect(result.current.apps).toHaveLength(0);
    rerender({ key: "play", messages });
    expect(result.current.apps).toHaveLength(2);
    expect(result.current.apps.at(-1)?.url).toBe(grant.url);
    expect(result.current.selected).toBeUndefined();
  });

  const savedGrantUrl = `${config.localOrigin}/a/w33k/report.html`;
  const saveGrant = (key: string) =>
    localStorage.setItem(
      `${SESSION_APPS_KEY_PREFIX}${key}`,
      JSON.stringify({
        latest: {
          sourceUrl: savedGrantUrl,
          url: savedGrantUrl,
          label: "report.html",
          artifactToken: "w33k",
          announcementId: `play:${savedGrantUrl}`,
        },
        dismissed: [],
      }),
    );

  it("offers a saved play app on reopen without opening it", () => {
    localStorage.setItem(UI_KEYS.sessionRightPane, "true");
    saveGrant("reopened");
    invalidateLocalStorageValues();
    invalidateSessionApps();
    const { result } = renderHook(() =>
      useSessionRightPane("reopened", [], config, true, "reopened"),
    );
    expect(result.current.apps.map((app) => app.url)).toEqual([savedGrantUrl]);
    // Storage cannot establish that a week-old grant is still alive.
    expect(result.current.selected).toBeUndefined();
    expect(result.current.expanded).toBe(false);
  });

  it("keeps a saved play app as the latest over loaded history", () => {
    saveGrant("history");
    invalidateLocalStorageValues();
    invalidateSessionApps();
    const { result } = renderHook(() =>
      useSessionRightPane("history", [output("one")], config, true, "history"),
    );
    expect(result.current.apps.map((app) => app.url)).toHaveLength(2);
    expect(result.current.apps.at(-1)?.url).toBe(savedGrantUrl);
    expect(
      JSON.parse(
        localStorage.getItem(`${SESSION_APPS_KEY_PREFIX}history`) ?? "{}",
      ).latest,
    ).toMatchObject({ announcementId: `play:${savedGrantUrl}` });
  });
});

describe("session right pane app persistence", () => {
  const sessionKey = "/project-1/session-1";
  const storageKey = `${SESSION_APPS_KEY_PREFIX}${sessionKey}`;
  const noMessages: readonly Message[] = [];

  beforeEach(() => {
    clearCurrentSessionViewer();
    localStorage.clear();
    invalidateLocalStorageValues();
    invalidateSessionApps();
  });

  const mount = () =>
    renderHook(() =>
      useSessionRightPane(sessionKey, noMessages, undefined, true, "session-1"),
    );

  it("leaves storage untouched for a session with no app URLs", () => {
    localStorage.setItem("unrelated-key", "unrelated");
    const before = localStorage.length;

    mount();

    expect(localStorage.length).toBe(before);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it("does not write its older App back when another tab publishes a newer one", () => {
    const messages = [output("older")];
    renderHook(() =>
      useSessionRightPane(sessionKey, messages, config, true, "session-1"),
    );
    const newer = JSON.stringify({
      latest: {
        sourceUrl: "http://localhost:19432/newer",
        url: "http://plan.localhost/newer",
        label: "plan/newer",
      },
      dismissed: [],
    });
    act(() => {
      localStorage.setItem(storageKey, newer);
      window.dispatchEvent(new StorageEvent("storage", { key: storageKey }));
    });
    expect(localStorage.getItem(storageKey)).toBe(newer);
  });

  it("removes a stored entry that has decayed to the default", () => {
    localStorage.setItem(storageKey, '{"dismissed":[]}');

    mount();

    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it("keeps a stored entry that still carries dismissals", () => {
    const stored = '{"dismissed":["vhost:announcement-1"]}';
    localStorage.setItem(storageKey, stored);

    mount();

    expect(localStorage.getItem(storageKey)).toBe(stored);
  });
});
