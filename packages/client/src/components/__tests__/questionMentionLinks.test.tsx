// @vitest-environment jsdom

import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type MouseEvent, type ReactNode, StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BossSessionLinksContext } from "../../contexts/BossSessionLinksContext";
import { AsyncQuestionsContext } from "../../contexts/AsyncQuestionsContext";
import { SchemaValidationProvider } from "../../contexts/SchemaValidationContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import type { AsyncQuestion } from "../../lib/asyncQuestions";
import { createIssueMentionLinks } from "../../lib/issueMentionLinks";
import type { InputRequest } from "../../types";
import { AsyncQuestionMessage } from "../AsyncQuestions";
import { IssueMentionLinksContext } from "../IssueMentionText";
import { QuestionAnswerPanel } from "../QuestionAnswerPanel";
import { askUserQuestionRenderer } from "../renderers/tools/AskUserQuestionRenderer";

vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "",
}));

const url = (key: string) => `https://tracker.test/browse/${key}`;
const links = createIssueMentionLinks(
  [1, 2, 3, 4].map((n) => ({
    key: `AIP-${n}`,
    url: url(`AIP-${n}`),
    provider: "jira",
  })),
);

function show(children: ReactNode, known = links) {
  return render(
    <StrictMode>
      <I18nProvider>
        <IssueMentionLinksContext value={known}>
          {children}
        </IssueMentionLinksContext>
      </I18nProvider>
    </StrictMode>,
  );
}

function expectLinks(root: HTMLElement, keys: string[]) {
  const anchors = [...root.querySelectorAll("a")];
  expect(anchors.map((a) => a.textContent)).toEqual(keys);
  expect(anchors.map((a) => a.href)).toEqual(keys.map(url));
  expect(root.querySelector("button a, a button")).toBeNull();
}

const question = {
  question: "Merge AIP-1 now?",
  header: "AIP-2",
  multiSelect: false,
  options: [
    { label: "Yes, with AIP-3", description: "Closes AIP-4" },
    { label: "No", description: "Wait" },
  ],
};

function panel(questions = [question]) {
  const onSubmit = vi.fn(async () => {});
  const request = {
    id: "r",
    sessionId: "s",
    type: "question",
    prompt: "",
    toolName: "AskUserQuestion",
    toolInput: { questions },
    timestamp: "2026-12-30T00:00:00.000Z",
  } as InputRequest;
  const view = show(
    <QuestionAnswerPanel
      request={request}
      sessionId="s"
      onSubmit={onSubmit}
      onDeny={vi.fn()}
    />,
  );
  return { ...view, onSubmit };
}

/** Whether the browser would still act on the key itself. */
function pressed(target: Element, key: string) {
  const event = createEvent.keyDown(target, { key });
  fireEvent(target, event);
  return !event.defaultPrevented;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("links issues in a blocking question without choosing the option", async () => {
  const { container, onSubmit } = panel();
  expectLinks(container, ["AIP-2", "AIP-1", "AIP-3", "AIP-4"]);
  const option = screen.getByRole("button", { name: "Yes, with AIP-3" });
  const link = screen.getByRole("link", { name: "AIP-3" });

  fireEvent.click(link);
  expect(option.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(option);
  expect(option.getAttribute("aria-pressed")).toBe("true");

  // With an answer chosen, Enter submits, except on a link, which it opens.
  expect(pressed(link, "Enter")).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(pressed(option, "Enter")).toBe(false);
  await waitFor(() =>
    expect(onSubmit).toHaveBeenCalledWith({
      "Merge AIP-1 now?": "Yes, with AIP-3",
    }),
  );
});

it("links a header's issue unless the question links it too", () => {
  const { container, unmount } = panel([
    { ...question, header: "AIP-1", question: "Is AIP-10 ready?", options: [] },
  ]);
  expectLinks(container, ["AIP-1"]);
  unmount();
  expectLinks(
    panel([{ ...question, header: "AIP-1", options: [] }]).container,
    ["AIP-1"],
  );
});

it("lets Tab reach links and otherwise changes the question", () => {
  const plain = {
    ...question,
    header: "Plain",
    question: "Ready?",
    options: [],
  };
  panel([question, plain, { ...plain, header: "Last", question: "Sure?" }]);
  const body = () => screen.getByRole("button", { name: /Other/ });
  expect(pressed(body(), "Tab")).toBe(true);
  expect(screen.getByText(/Merge/)).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: "Plain" }));
  expect(pressed(body(), "Tab")).toBe(false);
  expect(screen.getByText("Sure?")).toBeTruthy();
  // Nothing lies past the last question, so focus moves on.
  expect(pressed(body(), "Tab")).toBe(true);
});

it("links issues in async question cards without sending the option", () => {
  const submit = vi.fn(async () => true);
  const asked = {
    id: "q",
    messageId: "m",
    renderId: "m",
    index: 0,
    title: "Start AIP-1 or `AIP-2`?",
    options: ["Do AIP-3", "Neither"],
    mode: "async",
    age: 0,
  } satisfies AsyncQuestion;
  const state = {
    questions: [asked],
    records: {},
    activeId: null,
    submittingId: null,
    update: vi.fn(),
    submit,
  };
  const card = () => (
    <AsyncQuestionsContext.Provider value={state as never}>
      <AsyncQuestionMessage renderId="m" text="" fallback={() => null} />
    </AsyncQuestionsContext.Provider>
  );
  const { container, unmount } = show(card());
  // A key in inline code stays as written, as in prose.
  expectLinks(container, ["AIP-1", "AIP-3"]);
  fireEvent.click(screen.getByRole("link", { name: "AIP-3" }));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Do AIP-3" }));
  expect(submit).toHaveBeenCalledWith(asked, "Do AIP-3", undefined);
  unmount();

  // Without the feature's links, as in a public share, the text is plain.
  const shared = show(card(), null);
  expect(within(shared.container).queryAllByRole("link")).toEqual([]);
});

it("links issues in an answered question's transcript row", () => {
  const display = askUserQuestionRenderer.prepare({
    input: { questions: [question] },
    result: {
      questions: [question],
      answers: { [question.question]: "Yes, with AIP-3" },
    },
    status: "complete",
    isError: false,
  });
  expect(display.kind).toBe("rich");
  const { container } = show(
    <ToastProvider>
      <SchemaValidationProvider>
        {display.renderToolResult({ isStreaming: false, theme: "dark" })}
      </SchemaValidationProvider>
    </ToastProvider>,
  );
  expectLinks(container, ["AIP-2", "AIP-1", "AIP-3", "AIP-4"]);
});

it("opens a boss's session from a question without answering it", () => {
  const target = {
    sessionId: "d67e1bc5-1111-4222-8333-444455556666",
    projectId: "p",
    path: "/open",
    href: "/open",
  };
  const id = target.sessionId.slice(0, 8);
  const onClick = vi.fn((event: MouseEvent) => {
    event.preventDefault();
    return true;
  });
  const boss = {
    links: {
      byId: () => undefined,
      find: (text: string) =>
        text.length >= 8 && target.sessionId.includes(text)
          ? target
          : undefined,
    },
    onClick,
    onContextMenu: vi.fn(() => true),
    onPointerOver: vi.fn(),
  };
  const submit = vi.fn(async () => true);
  const state = {
    questions: [
      {
        id: "q",
        messageId: "m",
        renderId: "m",
        index: 0,
        title: `Stop ${id}?`,
        options: [`Stop ${id}`, "Keep deadbeef"],
        mode: "async",
        age: 0,
      },
    ],
    records: {},
    activeId: null,
    submittingId: null,
    update: vi.fn(),
    submit,
  };
  const asked = {
    question: "Which one?",
    header: id,
    multiSelect: false,
    options: [{ label: `Use ${id}`, description: `It is ${id}` }],
  };
  const { container } = show(
    <BossSessionLinksContext value={boss}>
      <AsyncQuestionsContext.Provider value={state as never}>
        <AsyncQuestionMessage renderId="m" text="" fallback={() => null} />
      </AsyncQuestionsContext.Provider>
      <QuestionAnswerPanel
        request={{ toolInput: { questions: [asked] } } as never}
        sessionId="s"
        onSubmit={vi.fn()}
        onDeny={vi.fn()}
      />
    </BossSessionLinksContext>,
  );
  const anchors = screen.getAllByRole("link", { name: id });
  // Card title and option; then the panel's header, label and description.
  expect(anchors).toHaveLength(5);
  expect(container.querySelector("button a, a button")).toBeNull();
  for (const anchor of anchors) fireEvent.click(anchor);
  expect(onClick).toHaveBeenCalledTimes(5);
  expect(submit).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole("button", { name: `Use ${id}` })
      .getAttribute("aria-pressed"),
  ).toBe("false");
  fireEvent.contextMenu(anchors[1]!);
  expect(boss.onContextMenu).toHaveBeenCalledTimes(1);
});
