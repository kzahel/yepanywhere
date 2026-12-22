import { act, cleanup, render, screen } from "@testing-library/react";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionMetadataProvider } from "../../../contexts/SessionMetadataContext";
import { I18nProvider } from "../../../i18n";
import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  reportSessionCollectionCreated,
  resetClientSummaryStoreForTests,
} from "../../../lib/clientSummaryStore";
import { getDeliveredBySession } from "../../../lib/deliveredBySession";
import { UserPromptBlock } from "../UserPromptBlock";

const state = vi.hoisted(() => ({
  basePath: "",
  username: null as string | null,
  resolved: true,
}));
vi.mock("../../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => state.basePath,
}));
vi.mock("../../../hooks/useActingPrincipal", async (original) => ({
  ...(await original<typeof import("../../../hooks/useActingPrincipal")>()),
  useActingPrincipal: () => ({
    principal: { username: state.username },
    resolved: state.resolved,
  }),
}));

beforeEach(() => {
  Object.assign(state, { basePath: "", username: null, resolved: true });
  resetClientSummaryStoreForTests();
});
afterEach(cleanup);

const userMessage = (extra: Partial<Message>): Message => ({
  type: "user",
  uuid: "turn",
  message: { role: "user", content: "Please review" },
  ...extra,
});

function renderPrompt(extra: Partial<Message>) {
  render(
    <MemoryRouter>
      <I18nProvider>
        <SessionMetadataProvider
          projectId="receiver-project"
          projectPath={null}
          sessionId="receiver"
        >
          <UserPromptBlock
            content="Please review"
            deliveredBy={getDeliveredBySession([userMessage(extra)])}
          />
        </SessionMetadataProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return screen.queryByRole("link");
}

it("links to the sender under the relay prefix and follows its live title", () => {
  state.basePath = "/-/relay/my-host/";
  const link = renderPrompt({
    deliveredBySession: {
      sessionId: "sender",
      projectId: "sender/project",
      title: "Saved title",
    },
  });
  expect(link?.getAttribute("href")).toBe(
    "/-/relay/my-host/projects/sender%2Fproject/sessions/sender",
  );
  expect(link?.textContent).toContain("Sent bySaved title");

  act(() =>
    reportSessionCollectionCreated(LOCAL_CLIENT_SUMMARY_SOURCE_KEY, {
      type: "session-created",
      timestamp: "2026-09-14T12:00:00.000Z",
      session: {
        id: "sender",
        title: "First prompt",
        fullTitle: "First prompt",
        customTitle: "Renamed live",
        createdAt: "2026-09-14T12:00:00.000Z",
        updatedAt: "2026-09-14T12:00:00.000Z",
        messageCount: 1,
        provider: "claude",
        projectId: "moved-project" as UrlProjectId,
        ownership: { owner: "none" },
      },
    }),
  );
  expect(screen.getByRole("link").textContent).toContain("Renamed live");
  expect(screen.getByRole("link").getAttribute("href")).toContain(
    "/projects/moved-project/",
  );
});

it("links a live echo that carries only the sender id", () => {
  const link = renderPrompt({
    messageMetadata: { deliveryIntent: "steer", sourceSessionId: "sender" },
  });
  expect(link?.getAttribute("href")).toBe(
    "/projects/receiver-project/sessions/sender",
  );
  expect(link?.textContent).toContain("another session");
});

it.each([
  ["an ordinary turn", {}, {}],
  [
    "a session's message to itself",
    { messageMetadata: { sourceSessionId: "receiver" } },
    {},
  ],
  [
    "a limited user",
    { deliveredBySession: { sessionId: "sender" } },
    { username: "lana" },
  ],
  [
    "an unresolved principal",
    { deliveredBySession: { sessionId: "sender" } },
    { resolved: false },
  ],
])("shows no sender for %s", (_name, extra, overrides) => {
  Object.assign(state, overrides);
  expect(renderPrompt(extra)).toBeNull();
  expect(screen.getByText("Please review")).toBeDefined();
});
