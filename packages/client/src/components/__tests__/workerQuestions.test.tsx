// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toUrlProjectId } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AsyncQuestionsProvider,
  useAsyncQuestions,
} from "../../contexts/AsyncQuestionsContext";
import { BossSessionLinksContext } from "../../contexts/BossSessionLinksContext";
import { SchemaValidationProvider } from "../../contexts/SchemaValidationContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { WorkerReplyContext } from "../../contexts/WorkerReplyContext";
import type { DraftControls } from "../../hooks/useDraftPersistence";
import { useWorkerReply } from "../../hooks/useWorkerReply";
import { I18nProvider } from "../../i18n";
import { createBossSessionLinks } from "../../lib/bossSessionLinks";
import type { SessionCollectionRecord } from "../../lib/clientSummaryCollections";
import { buildSessionDetailRenderItems } from "../../lib/sessionDetail/renderItems";
import { AsyncQuestionMessage } from "../AsyncQuestions";
import { UserPromptBlock } from "../blocks/UserPromptBlock";
import { WorkerReplyBanner } from "../WorkerReplyBanner";

/** Another in each test, because what one said is kept. */
let WORKER = "";
const PLACE = "ask=m1:0";
const PROJECT = toUrlProjectId("/work/app");

const { api, fetchJSON, summaries, server } = vi.hoisted(() => ({
  server: { capabilities: [] as string[], standing: "under" },
  api: {
    queueMessage: vi.fn(),
    resumeSession: vi.fn(),
    respondToInput: vi.fn(),
    getPendingInputRequest: vi.fn(),
  },
  fetchJSON: vi.fn(),
  summaries: { records: {} as Record<string, unknown> },
}));
vi.mock("../../api/client", () => ({ api, fetchJSON }));
vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "",
}));
vi.mock("../../hooks/useVersion", () => ({
  useRetainedVersionInfo: () => ({ capabilities: server.capabilities }),
}));
vi.mock("../../hooks/useProjectBosses", () => ({
  useBossStanding: () => server.standing,
}));
vi.mock("../../lib/clientSummaryStore", async (original) => ({
  ...(await original<object>()),
  useSessionCollectionRecord: (id: string | null) =>
    id ? summaries.records[id] : undefined,
}));

const links = () =>
  createBossSessionLinks(
    [
      {
        sessionId: WORKER,
        projectId: PROJECT,
        title: "Checkout",
      },
    ],
    (projectId, sessionId) => ({
      href: `/projects/${projectId}/sessions/${sessionId}`,
      path: `/projects/${projectId}/sessions/${sessionId}`,
    }),
  )!;

/** What the worker said, and the reply it has had. */
let answer: string | undefined;
const context = () => ({
  sessionId: WORKER,
  messages: [
    {
      id: "m1",
      role: "agent",
      matched: true,
      createdAt: null,
      text: "",
      truncated: false,
      html: "<p>Two <strong>carts</strong> exist.</p>",
      questions: [
        {
          index: 0,
          title: "Merge the carts or keep both?",
          options: ["Merge", "Keep both"],
          mode: "async",
          ...(answer === undefined ? {} : { answer }),
        },
      ],
    },
  ],
});

let draft = "";
const controls = {
  getDraft: () => draft,
  setDraft: (value: string) => {
    draft = value;
  },
  focus: vi.fn(),
} as Partial<DraftControls> as DraftControls;

const send = vi.fn(async () => true);
let sourceId = 0;

function Page({ text }: { text: string }) {
  const state = useAsyncQuestions()!;
  const reply = useWorkerReply({
    sourceKey: `s${sourceId}`,
    sessionId: "boss",
    draftControlsRef: { current: controls },
  });
  return (
    <WorkerReplyContext value={reply.start}>
      <button
        type="button"
        onClick={() =>
          state.observe(
            buildSessionDetailRenderItems({
              messages: [{ type: "assistant", uuid: "b1", content: text }],
            }),
          )
        }
      >
        load
      </button>
      <AsyncQuestionMessage
        renderId="b1"
        text={text}
        fallback={(prose) => <p>{prose}</p>}
      />
      {reply.mode && <WorkerReplyBanner mode={reply.mode} />}
      {reply.mode && (
        <button type="button" onClick={() => reply.mode!.send(draft)}>
          submit composer
        </button>
      )}
    </WorkerReplyContext>
  );
}

function wrap(children: ReactNode) {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <SchemaValidationProvider>
            <BossSessionLinksContext
              value={{
                links: links(),
                onClick: () => false,
                onContextMenu: () => false,
                onPointerOver: () => {},
              }}
            >
              {children}
            </BossSessionLinksContext>
          </SchemaValidationProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

function showCard(attributes: string, body = "", prose = "") {
  const text = `${prose}[YA-ASK mode=async${attributes && ` ${attributes}`}]\n${body}\n[/YA-ASK]`;
  const page = () => (
    <AsyncQuestionsProvider
      storageKey={`yep-async-questions:s${sourceId}:boss`}
      draftSignal={{
        getDraft: () => "",
        subscribeDraftChanges: () => () => {},
        publishDraftChange: () => {},
      }}
      send={send}
      quote={() => {}}
      focusComposer={() => {}}
    >
      <Page text={text} />
    </AsyncQuestionsProvider>
  );
  const view = wrap(page());
  fireEvent.click(screen.getByText("load"));
  return view;
}

const posted = () =>
  fetchJSON.mock.calls.flatMap(([path, init]) =>
    init?.method === "POST" ? [[path, JSON.parse(init.body)]] : [],
  );

beforeEach(() => {
  sourceId += 1;
  WORKER = `worker-0-${sourceId}`;
  answer = undefined;
  draft = "";
  server.capabilities = ["project-boss-direct-answers"];
  server.standing = "under";
  summaries.records = {
    [WORKER]: { id: WORKER, projectId: PROJECT, activity: "idle" },
  };
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  fetchJSON.mockImplementation(async (_path: string, init?: RequestInit) =>
    init?.method === "POST" ? { recorded: true } : context(),
  );
  api.queueMessage.mockResolvedValue({ queued: true });
  api.respondToInput.mockResolvedValue({ accepted: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const inherited = () => `session=${WORKER} ${PLACE}`;

it("takes the worker's words and sends the answer to the worker, telling the boss only in passing", async () => {
  showCard(inherited());
  fireEvent.click(await screen.findByRole("button", { name: "Merge" }));
  await screen.findByText("Sent to worker-0: Merge");
  expect(api.queueMessage.mock.calls[0]!.slice(0, 2)).toEqual([
    WORKER,
    "> Merge the carts or keep both?\n\nMerge",
  ]);
  expect(posted()).toEqual([
    [
      `/sessions/${WORKER}/project-boss/answers`,
      { pointer: PLACE, answer: "Merge" },
    ],
  ]);
  expect(send).not.toHaveBeenCalled();
});

it("shows the boss's words but quotes the worker's, and resumes a stopped worker", async () => {
  api.queueMessage.mockRejectedValue(
    Object.assign(new Error("No active process"), { status: 404 }),
  );
  api.resumeSession.mockResolvedValue({ processId: "x" });
  showCard(inherited(), "Q: One cart?\nOptions: Yes | No");
  // At once, before the worker's own words are read.
  fireEvent.click(screen.getByRole("button", { name: "Yes" }));
  await screen.findByText("Sent to worker-0: Yes");
  expect(api.resumeSession.mock.calls[0]!.slice(0, 3)).toEqual([
    PROJECT,
    WORKER,
    "> Merge the carts or keep both?\n\nYes",
  ]);
});

it("keeps an answer that could not be sent", async () => {
  api.queueMessage.mockRejectedValue(new Error("offline"));
  showCard(inherited());
  fireEvent.click(await screen.findByRole("button", { name: "Merge" }));
  await screen.findByRole("alert");
  expect(screen.queryByText(/^Sent to/)).toBeNull();
  expect(posted()).toEqual([]);
});

it("does not send to a session that is not under this boss", async () => {
  showCard("session=stranger-0001 ask=m1:0", "Q: Deploy?\nOptions: Yes");
  fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(fetchJSON).not.toHaveBeenCalled();
  expect(api.queueMessage).not.toHaveBeenCalled();
});

it("closes the card when the user answers in the worker instead", async () => {
  const listed = {
    questions: [{ messageId: "m1", index: 0, title: "Merge?", age: 0 }],
    omitted: false,
  };
  summaries.records[WORKER] = {
    id: WORKER,
    asyncQuestions: listed,
  } as Partial<SessionCollectionRecord>;
  showCard(inherited());
  await screen.findByRole("button", { name: "Merge" });
  answer = "Keep both, please";
  summaries.records[WORKER] = {
    id: WORKER,
    asyncQuestions: { questions: [], omitted: false },
  };
  fireEvent.click(screen.getByText("Dismiss"));
  await screen.findByText("Answered in worker-0: Keep both, please");
});

it.each([
  ["", ["project-boss-direct-answers"]],
  [" on a server that cannot read what was said before it", []],
])(
  "answers a harness's own question through its request%s",
  async (_, capabilities) => {
    server.capabilities = capabilities;
    api.getPendingInputRequest.mockResolvedValue({
      request: {
        id: "r1",
        sessionId: WORKER,
        type: "question",
        prompt: "",
        timestamp: "",
        toolInput: {
          questions: [{ question: "Which cart?", options: [{ label: "Old" }] }],
        },
      },
    });
    showCard(`session=${WORKER} request=r1`);
    fireEvent.click(await screen.findByRole("button", { name: "Old" }));
    await screen.findByText("Sent to worker-0: Old");
    expect(api.respondToInput).toHaveBeenCalledWith(WORKER, "r1", "approve", {
      "Which cart?": "Old",
    });
    expect(api.queueMessage).not.toHaveBeenCalled();
    if (!capabilities.length) expect(fetchJSON).not.toHaveBeenCalled();
  },
);

it("lends the composer to one reply and gives the boss's draft back", async () => {
  draft = "Boss draft";
  showCard(inherited());
  await screen.findByRole("button", { name: "Merge" });
  fireEvent.click(screen.getByText("Reply in composer"));
  expect(draft).toBe("> Merge the carts or keep both?\n\n");
  expect(screen.getByTestId("worker-reply").textContent).toContain(
    "Replying directly to worker-0 (Checkout)",
  );

  // Nothing written yet: it stays a reply.
  fireEvent.click(screen.getByText("submit composer"));
  expect(screen.getByTestId("worker-reply")).toBeTruthy();

  draft += "Merge them\n\nand tell me";
  fireEvent.click(screen.getByText("submit composer"));
  // Back before the answer has even arrived.
  expect(draft).toBe("Boss draft");
  expect(screen.queryByTestId("worker-reply")).toBeNull();
  await waitFor(() =>
    expect(api.queueMessage.mock.calls[0]![1]).toBe(
      "> Merge the carts or keep both?\n\nMerge them\n\nand tell me",
    ),
  );
  expect(send).not.toHaveBeenCalled();
});

it("keeps what was typed when a composer reply is cancelled or a reload interrupts it", async () => {
  draft = "Boss draft";
  const { unmount } = showCard(inherited());
  await screen.findByRole("button", { name: "Merge" });
  fireEvent.click(screen.getByText("Reply in composer"));
  draft += "Half an answer";
  unmount();
  showCard(inherited());
  expect(screen.getByTestId("worker-reply")).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(draft).toBe("Boss draft");
  fireEvent.click(await screen.findByText("Write a reply"));
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Half an answer",
  );
});

it("puts a link to each question in the boss's note, and shows its context on hover", async () => {
  wrap(
    <UserPromptBlock
      content={`<ya-boss>\nNews:\n- Checkout (session ${WORKER}, claude, idle): ended a turn\n  async ask: Merge? / Name? [${PLACE} ask=m1:1]\n  User answered worker-0 (ask=m0:0): "Yes"\n</ya-boss>\n\nNews of the sessions under you.`}
    />,
  );
  const icons = screen.getAllByRole("link", {
    name: "Open the question in Checkout",
  });
  expect(icons.map((icon) => icon.getAttribute("href"))).toEqual(
    ["m1%3A0", "m1%3A1"].map(
      (place) =>
        `/projects/${PROJECT}/sessions/${WORKER}?tailTurns=32&ask=${place}`,
    ),
  );
  expect(document.body.textContent).toContain("async ask: Merge? / Name?");
  expect(document.body.textContent).not.toContain("[ask=");
  expect(fetchJSON).not.toHaveBeenCalled();

  const icon = icons[0]!;
  fireEvent.pointerEnter(icon, { pointerType: "mouse", clientX: 1 });
  vi.spyOn(icon, "matches").mockReturnValue(true);
  fireEvent.pointerMove(icon, { pointerType: "mouse", clientX: 1 });
  const card = await screen.findByRole("tooltip");
  await waitFor(() => expect(card.textContent).toContain("Two carts exist."));
  expect(card.textContent).toContain("Merge the carts or keep both?");
  fireEvent.pointerLeave(card);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});

it("says who sent an answer, also when the worker's own news of it comes first", async () => {
  let arrive = (_: unknown) => {};
  api.queueMessage.mockReturnValue(
    new Promise((resolve) => {
      arrive = resolve;
    }),
  );
  const listed = {
    questions: [{ messageId: "m1", index: 0, title: "M", age: 0 }],
  };
  summaries.records[WORKER] = { id: WORKER, asyncQuestions: listed };
  showCard(inherited());
  await screen.findByRole("button", { name: "Merge" });
  fireEvent.click(screen.getByText("Reply in composer"));
  draft += "Merge";
  answer = "Merge";
  summaries.records[WORKER] = {
    id: WORKER,
    asyncQuestions: { questions: [], omitted: false },
  };
  fireEvent.click(screen.getByText("submit composer"));
  await screen.findByText("Answered in worker-0: Merge");
  arrive({ queued: true });
  await screen.findAllByText("Sent to worker-0: Merge");
  expect(screen.queryByText("Answered in worker-0: Merge")).toBeNull();
});

it.each(["gone", "unknown"])(
  "sends no reply kept over a reload to a session whose place under the boss is %s",
  async (standing) => {
    draft = "Boss draft";
    const { unmount } = showCard(inherited());
    await screen.findByRole("button", { name: "Merge" });
    fireEvent.click(screen.getByText("Reply in composer"));
    draft += "Merge";
    unmount();
    server.standing = standing;
    showCard(inherited());
    await screen.findByText("Merge the carts or keep both?");
    if (standing === "unknown") {
      fireEvent.click(screen.getByText("submit composer"));
      // It waits for the roster, with all that was written.
      expect(draft).toBe("> Merge the carts or keep both?\n\nMerge");
      expect(screen.getByTestId("worker-reply")).toBeTruthy();
    } else {
      await waitFor(() =>
        expect(screen.queryByTestId("worker-reply")).toBeNull(),
      );
      expect(draft).toBe("Boss draft");
      fireEvent.click(await screen.findByText("Write a reply"));
      expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
        "Merge",
      );
    }
    expect(api.queueMessage).not.toHaveBeenCalled();
  },
);

const listQuestions = (...titles: string[]) => {
  summaries.records[WORKER] = {
    id: WORKER,
    projectId: PROJECT,
    asyncQuestions: {
      questions: titles.map((title, index) => ({
        messageId: "m1",
        index,
        title,
        age: 0,
      })),
      omitted: false,
    },
  };
};
const questionLink = () =>
  screen.queryByRole("link", { name: "Open the question in Checkout" });

it("links a boss's own question to the one it is about by its words, and keeps the link and the boss's answer", async () => {
  listQuestions("Rename the old column?", "Merge the carts or keep both?");
  const body = () =>
    `Q: For ${WORKER}: merge both carts now?\nOptions: Merge | Wait`;
  const { unmount } = showCard("", body());
  expect(questionLink()?.getAttribute("href")).toContain("ask=m1%3A1");
  expect(screen.getByText("Answers this boss")).toBeTruthy();
  // The worker no longer lists it once it has its answer.
  unmount();
  listQuestions();
  showCard("", body());
  expect(questionLink()?.getAttribute("href")).toContain("ask=m1%3A1");
  // Words are no ground for sending the user's answer to another session.
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(api.queueMessage).not.toHaveBeenCalled();
  expect(posted()).toEqual([]);
});

it("takes the session from the message where the question names none", () => {
  listQuestions("Merge the carts or keep both?");
  showCard("", "Q: Merge both carts?", `**\`${WORKER}\` finished.**\n\n`);
  expect(questionLink()).toBeTruthy();
});

it.each([
  ["names no session", () => "Q: Merge the carts?"],
  ["is about something else", () => `Q: Stop ${WORKER} for today?`],
])("shows no such link on a question that %s", (_, body) => {
  listQuestions("Merge the carts or keep both?");
  showCard("", body());
  expect(questionLink()).toBeNull();
});
