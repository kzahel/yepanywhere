import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import type { SessionContentSearchBatch } from "@yep-anywhere/shared";
import type { GlobalSessionItem } from "../../../api/globalSessionItem";
import type { GlobalSessionsResponse } from "../../../api/globalSessions";
import { I18nProvider } from "../../../i18n";
import { GlobalSessionsPage } from "../../../pages/GlobalSessionsPage";
import "../../../styles/purposeGlobals";

/**
 * The real All Sessions page over a server whose turn search never runs dry,
 * so results are still arriving at every key.
 */
const SESSION_COUNT = 1000;
const MATCHES_PER_BATCH = 16;
const BATCH_LATENCY_MS = 20;

declare global {
  interface Window {
    /** When each content-search batch reached the page. */
    searchBatches: number[];
  }
}

const updatedAt = new Date(Date.now() - 60_000).toISOString();
const sessions = Array.from(
  { length: SESSION_COUNT },
  (_, index): GlobalSessionItem => ({
    id: `typing-${index}`,
    title: `Session ${index}`,
    fullTitle: `Session ${index}`,
    createdAt: updatedAt,
    updatedAt,
    messageCount: 32,
    provider: "claude",
    projectId: "project-1",
    projectName: "Alpha",
    ownership: { owner: "none" },
  }),
);

function catalog(): GlobalSessionsResponse {
  return {
    sessions,
    hasMore: false,
    stats: {
      totalCount: SESSION_COUNT,
      unreadCount: 0,
      starredCount: 0,
      archivedCount: 0,
      providerCounts: { claude: SESSION_COUNT },
      executorCounts: {},
    },
    projects: [],
  };
}

function searchBatch(cursor: string | undefined): SessionContentSearchBatch {
  const page = Number(cursor ?? 0);
  return {
    matches: Array.from({ length: MATCHES_PER_BATCH }, (_, index) => {
      const ordinal = page * MATCHES_PER_BATCH + index;
      const searchText = `quasarneedle turn ${ordinal} ${"prose ".repeat(120)}`;
      return {
        id: `turn-${ordinal}`,
        role: ordinal % 2 ? ("assistant" as const) : ("user" as const),
        ordinal,
        timestamp: updatedAt,
        preview: searchText.slice(0, 140),
        searchText,
      };
    }),
    includesSearchText: true,
    cursor: String(page + 1),
    done: false,
    partial: false,
    bytesRead: 16_384,
  };
}

function respond(url: URL, init: RequestInit | undefined): Response {
  if (url.pathname === "/api/sessions") return Response.json(catalog());
  if (url.pathname === "/api/sessions/content-search") {
    const { cursor } = JSON.parse(String(init?.body)) as { cursor?: string };
    window.searchBatches.push(performance.now());
    return Response.json(searchBatch(cursor));
  }
  return Response.json({ error: "Not in this fixture" }, { status: 404 });
}

/** @public Imported by the page `searchTyping.browser.test.ts` serves. */
export function mountSearchTypingFixture(root: HTMLElement) {
  window.searchBatches = [];
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input,
      location.href,
    );
    if (!url.pathname.startsWith("/api/")) return nativeFetch(input, init);
    await new Promise((resolve) => setTimeout(resolve, BATCH_LATENCY_MS));
    init?.signal?.throwIfAborted();
    return respond(url, init);
  };
  createRoot(root).render(
    <I18nProvider>
      <MemoryRouter initialEntries={["/sessions"]}>
        <Routes>
          <Route
            element={
              <Outlet
                context={{ isWideScreen: true, setRightPaneExpanded() {} }}
              />
            }
          >
            <Route path="/sessions" element={<GlobalSessionsPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}
