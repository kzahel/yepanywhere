import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
} from "@testing-library/react";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionMetadataProvider } from "../../../contexts/SessionMetadataContext";
import { PublicShareProvider } from "../../../contexts/PublicShareContext";
import { PublicShareDelegationProvider } from "../../../contexts/PublicShareDelegationContext";
import { I18nProvider } from "../../../i18n";
import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  reportSessionCollectionCreated,
  resetClientSummaryStoreForTests,
} from "../../../lib/clientSummaryStore";
import { getDeliveredBySession } from "@yep-anywhere/shared/transcript/turnSender";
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

it("links only included senders within the share, even with a signed-in reader", () => {
  const displayed = (memberKey: string) =>
    getDeliveredBySession([{ ...userMessage({}), deliveredBy: { memberKey } }]);
  render(
    <MemoryRouter>
      <I18nProvider>
        <PublicShareProvider
          value={{
            projectId: null,
            relayUrl: "",
            relayUsername: "",
            secret: "share",
          }}
        >
          <PublicShareDelegationProvider
            value={{
              members: [{ key: "worker", kind: "worker", title: "Review" }],
              currentKey: "root",
              memberLink: (key) => "/share/test?member=" + key,
            }}
          >
            <UserPromptBlock
              content="Included"
              deliveredBy={displayed("worker")}
            />
            <UserPromptBlock
              content="Excluded"
              deliveredBy={displayed("unknown")}
            />
            <UserPromptBlock
              content="Private"
              deliveredBy={{
                sessionId: "private",
                projectId: "other" as UrlProjectId,
              }}
            />
          </PublicShareDelegationProvider>
        </PublicShareProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  expect(screen.getByRole("link").getAttribute("href")).toBe(
    "/share/test?member=worker",
  );
});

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

it("links the sessions a boss note names, open or folded, but not in a share", () => {
  const prompt = (
    <UserPromptBlock
      content={`<ya-boss>
News
- Build (release) (session worker, claude, idle): Task complete now — Passed
</ya-boss>

News of the sessions under you.`}
    />
  );
  const { unmount } = render(
    <MemoryRouter>
      <I18nProvider>
        <SessionMetadataProvider
          projectId="boss-project"
          projectPath={null}
          sessionId="boss"
        >
          {prompt}
        </SessionMetadataProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  const href = () =>
    screen.getByRole("link", { name: "Build (release)" }).getAttribute("href");
  expect(href()).toBe("/projects/boss-project/sessions/worker");
  fireEvent.click(screen.getByText("Yep Anywhere told the boss"));
  expect(screen.getByText("Task complete")).toBeDefined();
  expect(href()).toBe("/projects/boss-project/sessions/worker");
  unmount();

  render(
    <MemoryRouter>
      <I18nProvider>
        <PublicShareProvider
          value={{
            projectId: null,
            relayUrl: "",
            relayUsername: "",
            secret: "share",
          }}
        >
          {prompt}
        </PublicShareProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  expect(screen.getByText("Build (release)")).toBeDefined();
  expect(screen.queryByRole("link")).toBeNull();
});
