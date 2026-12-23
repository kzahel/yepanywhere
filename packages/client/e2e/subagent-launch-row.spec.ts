import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import {
  json,
  openSessionPage,
  projectId,
  sessionId,
  type SessionPageHarness,
  typeEachKeyWithin100ms,
  userTurn,
} from "./support/session-page-harness.js";
import { recordUiCapture } from "./support/ui-capture.js";

/**
 * Launch rows from the record shapes real providers write, read through the
 * session page, its live provider record and the child page.
 */

test.use({ serviceWorkers: "block" });

// Launch rows are activity, which the conversation view folds away.
test.beforeEach(({ page }) =>
  page.addInitScript(() =>
    localStorage.setItem("yep-anywhere-conversation-view-enabled", "false"),
  ),
);

const VIEWPORTS = [
  { name: "desktop", width: 1000, height: 600 },
  { name: "phone", width: 375, height: 812 },
] as const;

/** Opaque like Codex's own encrypted child message, and not one of them. */
const ENCRYPTED = `gAAAAAB${"synthetic-ciphertext_".repeat(9)}`;

const at = (minute: number) =>
  new Date(Date.UTC(2026, 0, 2, 10, minute)).toISOString();

const call = (id: string, name: string, input: object, minute: number) => ({
  type: "assistant",
  uuid: `use-${id}`,
  timestamp: at(minute),
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input }],
  },
});

const result = (
  id: string,
  content: unknown,
  minute: number,
  extra: { toolUseResult?: unknown; isError?: boolean } = {},
) => ({
  type: "user",
  uuid: `result-${id}`,
  timestamp: at(minute),
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content,
        ...(extra.isError ? { is_error: true } : {}),
      },
    ],
  },
  ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}),
});

const child = (
  id: string,
  title: string,
  extra: Partial<ProviderChildSessionSummary> = {},
): ProviderChildSessionSummary => ({
  id,
  parentSessionId: sessionId,
  title,
  updatedAt: at(5),
  ...extra,
});

const claudeMessages = [
  userTurn("turn-1", "First request about the parser", 0),
  call(
    "toolu_done",
    "Agent",
    {
      description: "Benchmark the parser",
      prompt: "Run the benchmark once.",
      subagent_type: "general-purpose",
      model: "haiku",
      run_in_background: false,
    },
    1,
  ),
  result("toolu_done", [{ type: "text", text: "Parsed in 0.9 s." }], 2, {
    toolUseResult: {
      status: "completed",
      prompt: "Run the benchmark once.",
      agentId: "a11111111111111d1",
      agentType: "general-purpose",
      content: [{ type: "text", text: "Parsed in 0.9 s." }],
      resolvedModel: "claude-haiku-5-5",
      totalDurationMs: 4_829,
      totalTokens: 20_455,
      totalToolUseCount: 1,
    },
  }),
  call(
    "toolu_background",
    "Agent",
    {
      description: "Review the lexer",
      prompt: "Review it in the background.",
      run_in_background: true,
    },
    3,
  ),
  result(
    "toolu_background",
    [{ type: "text", text: "Async agent launched successfully." }],
    3,
    {
      toolUseResult: {
        isAsync: true,
        status: "async_launched",
        agentId: "a22222222222222b2",
        description: "Review the lexer",
        resolvedModel: "claude-haiku-5-5",
        prompt: "Review it in the background.",
        outputFile: "/tmp/tasks/a22222222222222b2.output",
        canReadOutputFile: true,
        canContinueAgent: true,
      },
    },
  ),
  call(
    "toolu_running",
    "Agent",
    {
      description: "Sleep silently for a while",
      prompt: "Sleep.",
      subagent_type: "Explore",
    },
    4,
  ),
];

const claudeChildren = [
  child("a33333333333333r3", "Sleep silently for a while", {
    agentType: "Explore",
    toolUseId: "toolu_running",
  }),
  child("a22222222222222b2", "Review the lexer", {
    toolUseId: "toolu_background",
  }),
  child("a11111111111111d1", "Benchmark the parser", {
    agentType: "general-purpose",
    toolUseId: "toolu_done",
  }),
];

const codexMessages = [
  userTurn("turn-1", "First request about the parser", 0),
  call(
    "call_quick",
    "spawn_agent",
    { task_name: "probe_quick", message: ENCRYPTED },
    1,
  ),
  result("call_quick", '{"task_name":"/root/probe_quick"}', 1),
  call(
    "call_rejected",
    "spawn_agent",
    { task_name: "Probe-Silent", message: ENCRYPTED },
    2,
  ),
  result(
    "call_rejected",
    "agent_name must use only lowercase letters, digits, and underscores",
    2,
  ),
  call(
    "call_silent",
    "spawn_agent",
    { task_name: "probe_silent", message: ENCRYPTED },
    3,
  ),
  result("call_silent", '{"task_name":"/root/probe_silent"}', 3),
  call(
    "call_message",
    "send_message",
    { target: "probe_silent", message: ENCRYPTED },
    4,
  ),
  result("call_message", "", 4),
  call("call_wait", "wait_agent", { timeout_ms: 60_000 }, 5),
  result("call_wait", '{"message":"Wait timed out.","timed_out":true}', 6),
  call("call_interrupt", "interrupt_agent", { target: "/root/probe_quick" }, 6),
];

const codexChildren = [
  // Found live, before the parent's own launch record was read again.
  child("01a2a221-fac1-7701-ba68-7ad04efb7657", "probe_silent"),
  child("01a2a221-e1b1-7531-8032-c63559412885", "probe_quick", {
    toolUseId: "call_quick",
  }),
];

type SubagentState = {
  id: string;
  status: "running" | "completed" | "failed" | "interrupted" | "settled";
};

/** The provider record the session stream publishes on every change. */
const reportSubagents = (
  harness: SessionPageHarness,
  subagents: SubagentState[],
) =>
  harness.emit("status", {
    sessionId,
    state: "in-turn",
    liveness: {
      checkedAt: new Date().toISOString(),
      derivedStatus: "verified-progressing",
      activeWorkKind: "agent-turn",
      state: "in-turn",
      evidence: [],
      lastProviderMessageAt: null,
      lastRawProviderEventAt: null,
      lastRawProviderEventSource: null,
      lastStateChangeAt: at(0),
      lastVerifiedProgressAt: null,
      lastVerifiedIdleAt: null,
      lastLivenessProbeAt: null,
      lastLivenessProbeStatus: null,
      lastLivenessProbeSource: null,
      silenceMs: null,
      longSilenceThresholdMs: 60_000,
      queueDepth: 0,
      deferredQueueDepth: 0,
      providerRetention: { retained: false, reasons: [], subagents },
    },
  });

const SCENES = {
  claude: {
    messages: claudeMessages,
    providerChildren: claudeChildren,
    subagents: [
      { id: "a33333333333333r3", status: "running" },
      { id: "a22222222222222b2", status: "completed" },
    ] as SubagentState[],
  },
  codex: {
    messages: codexMessages,
    providerChildren: codexChildren,
    subagents: [
      { id: "01a2a221-fac1-7701-ba68-7ad04efb7657", status: "running" },
      { id: "01a2a221-e1b1-7531-8032-c63559412885", status: "interrupted" },
    ] as SubagentState[],
  },
};

for (const viewport of VIEWPORTS) {
  for (const [provider, scene] of Object.entries(SCENES)) {
    test(`captures ${provider} launch rows on ${viewport.name}`, async ({
      page,
      baseURL,
    }) => {
      test.skip(!process.env.YEP_E2E_UI_CAPTURE_DIR, "captures only");
      test.setTimeout(90_000);
      await page.setViewportSize(viewport);
      const harness = await openSessionPage(page, baseURL!, {
        owner: "self",
        processState: "in-turn",
        messages: scene.messages,
        session: { provider, providerChildren: scene.providerChildren },
      });
      reportSubagents(harness, scene.subagents);
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      await recordUiCapture(page, `${provider}-${viewport.name}`, viewport);
    });
  }
}

const launchRow = (page: Page, name: string) =>
  page.locator("[data-subagent-launch]").filter({
    has: page.locator("[data-subagent-name]").getByText(name, { exact: true }),
  });

test("opens a running child from its launch row and returns", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const harness = await openSessionPage(page, baseURL!, {
    owner: "self",
    processState: "in-turn",
    messages: SCENES.claude.messages,
    session: { provider: "claude", providerChildren: claudeChildren },
  });
  reportSubagents(harness, SCENES.claude.subagents);
  const childPath = `/projects/${projectId}/sessions/${sessionId}/agents/a33333333333333r3`;
  await harness.answer("GET", childPath, (route) =>
    json(route, 200, {
      status: "running",
      description: "Sleep silently for a while",
      agentType: "Explore",
      messages: [userTurn("child-1", "Sleep in the child transcript.", 4)],
    }),
  );

  const running = launchRow(page, "Sleep silently for a while");
  await expect(running).toHaveAttribute("data-subagent-launch", "running");
  await running.getByRole("link", { name: "Open" }).click();

  await expect(page).toHaveURL(new RegExp(`${childPath}$`));
  await expect(
    page.getByRole("heading", { level: 1, name: "Sleep silently for a while" }),
  ).toBeVisible();
  const main = page.getByRole("main").last();
  await expect(main.getByText("Sleep in the child transcript.")).toBeVisible();
  await expect(page.getByText("Running", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: /Open parent/ }).click();
  await expect(launchRow(page, "Benchmark the parser")).toBeVisible();
});

test("keeps a finished child's answer readable in its row", async ({
  page,
  baseURL,
}) => {
  await openSessionPage(page, baseURL!, {
    owner: "none",
    messages: SCENES.claude.messages,
    session: { provider: "claude", providerChildren: claudeChildren },
  });
  const done = launchRow(page, "Benchmark the parser");
  await expect(done).toHaveAttribute("data-subagent-launch", "completed");
  await expect(done.getByText("Parsed in 0.9 s.")).toBeHidden();
  await done.getByRole("button", { name: /Benchmark the parser/ }).click();
  await expect(done.getByText("Parsed in 0.9 s.")).toBeVisible();
});

test("never puts Codex's encrypted message on the page", async ({
  page,
  baseURL,
}) => {
  const harness = await openSessionPage(page, baseURL!, {
    owner: "self",
    processState: "in-turn",
    messages: SCENES.codex.messages,
    session: { provider: "codex", providerChildren: codexChildren },
  });
  reportSubagents(harness, SCENES.codex.subagents);
  await expect(launchRow(page, "probe_silent")).toHaveAttribute(
    "data-subagent-launch",
    "running",
  );
  const refused = launchRow(page, "Probe-Silent");
  await expect(refused).toHaveAttribute("data-subagent-launch", "failed");
  await expect(refused.getByText(/must use only lowercase/)).toBeVisible();
  await expect(refused.getByRole("link")).toHaveCount(0);
  await expect(page.getByText("subagents · timed out")).toBeVisible();
  expect(await page.content()).not.toContain("gAAAA");
});

for (const viewport of VIEWPORTS) {
  test(`keeps every keystroke while children change state on ${viewport.name}`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const harness = await openSessionPage(page, baseURL!, {
      owner: "self",
      processState: "in-turn",
      messages: SCENES.claude.messages,
      session: { provider: "claude", providerChildren: claudeChildren },
    });
    const states = ["running", "completed", "failed", "interrupted"] as const;
    const running = launchRow(page, "Sleep silently for a while");
    await typeEachKeyWithin100ms(
      harness.composer,
      "Reply typed while three subagents keep changing state.",
      (typed) => {
        const at = (offset: number) =>
          states[(typed.length + offset) % states.length]!;
        reportSubagents(harness, [
          { id: "a33333333333333r3", status: at(0) },
          { id: "a22222222222222b2", status: at(1) },
          { id: "a11111111111111d1", status: at(2) },
        ]);
      },
    );
    for (const status of states) {
      reportSubagents(harness, [{ id: "a33333333333333r3", status }]);
      await expect(running).toHaveAttribute("data-subagent-launch", status);
    }
  });
}
