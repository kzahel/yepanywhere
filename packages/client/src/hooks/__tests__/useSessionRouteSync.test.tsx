// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import {
  createMemoryRouter,
  RouterProvider,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionRouteSync } from "../useSessionRouteSync";

vi.mock("../useRecentSessions", () => ({ recordSessionVisit: vi.fn() }));
afterEach(cleanup);

type Inputs = Parameters<typeof useSessionRouteSync>[0];

const state = { seed: "kept" };

/** Mounts the hook at a session URL behind one earlier history entry. */
async function openAt(
  actualSessionId: string,
  session: Record<string, unknown> | null,
) {
  function Page() {
    const location = useLocation();
    const navigate = useNavigate();
    // The page reads both ids from its URL.
    const [, , projectId = "", , sessionId = ""] = location.pathname.split("/");
    useSessionRouteSync({
      sessionId,
      projectId,
      actualSessionId,
      session: session as Inputs["session"],
      location,
      navigate,
      basePath: "",
      isDomLingerParked: false,
    });
    return null;
  }
  const router = createMemoryRouter(
    [
      { path: "/projects/:projectId/sessions/:sessionId", element: <Page /> },
      { path: "*", element: null },
    ],
    {
      initialEntries: [
        "/inbox",
        { pathname: "/projects/p1/sessions/s1", search: "?pin=1", state },
      ],
    },
  );
  await act(async () => {
    render(<RouterProvider router={router} />);
  });
  return router;
}

// Replacing keeps the page's router state and leaves Back on the prior page.
it.each([
  ["a temporary id's real id", "real", null, "/projects/p1/sessions/real"],
  [
    "the canonical project",
    "s1",
    { projectId: "p2" },
    "/projects/p2/sessions/s1",
  ],
  [
    "a native id with its family",
    "s1",
    {
      projectId: "p1",
      nativeSessionId: "native",
      nativeSessionFamily: "codex",
    },
    "/projects/p1/sessions/codex/native",
  ],
] as const)(
  "replaces the URL with %s in place",
  async (_case, actualSessionId, session, pathname) => {
    const router = await openAt(actualSessionId, session);
    expect(router.state.location.pathname).toBe(pathname);
    expect(router.state.location.state).toEqual(state);
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe("/inbox");
  },
);
