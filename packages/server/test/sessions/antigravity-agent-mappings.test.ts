import { expect, it } from "vitest";
import {
  collectAntigravitySpawnCalls,
  mapAntigravityLaunches,
  mapEmbeddedAntigravityCalls,
} from "../../src/sessions/antigravity-agent-mappings.js";
import type { AntigravitySummaryRow } from "../../src/sessions/antigravity-summaries.js";
import type { Message } from "../../src/supervisor/types.js";

const childId = (n: number) => `22222222-2222-4222-8222-22222222222${n}`;
const child = (n: number, extra: Partial<AntigravitySummaryRow> = {}) =>
  [childId(n), { conversationId: childId(n), ...extra }] as [
    string,
    AntigravitySummaryRow,
  ];
const spawn = (id: string, input: Record<string, unknown> = {}) => ({
  type: "tool_use",
  name: "spawn_agent",
  id,
  input,
});
const result = (id: string, n: number, isError = false) => ({
  type: "tool_result",
  tool_use_id: id,
  is_error: isError,
  content: JSON.stringify({ agent_id: childId(n) }),
});
const page = (...content: unknown[]) =>
  [{ type: "assistant", message: { content } }] as Message[];

it("maps calls by result, never a failed one, and leaves the rest to launches", () => {
  const children = new Map([
    child(1, { agentName: "native", title: "Native title", nestingDepth: 2 }),
    child(2, { title: "Second title", nestingDepth: 0 }),
    child(3),
  ]);
  const spawned = collectAntigravitySpawnCalls(
    page(
      spawn("named", { description: "Role", subagent_type: "type" }),
      spawn("titled", { role: "fallback-type" }),
      spawn("failed"),
      spawn("foreign", { prompt: "look" }),
      result("named", 1),
      result("titled", 2),
      // A failure is final, whichever side of a success it lands on.
      result("failed", 3),
      result("failed", 3, true),
      result("failed", 3),
      // Not a verified direct child.
      result("foreign", 9),
    ),
    children,
  );

  expect(mapEmbeddedAntigravityCalls(spawned, children)).toEqual({
    mappings: [
      {
        toolUseId: "named",
        agentId: childId(1),
        agentType: "native",
        description: "Role",
        spawnDepth: 2,
      },
      {
        toolUseId: "titled",
        agentId: childId(2),
        agentType: "fallback-type",
        description: "Second title",
      },
    ],
    unresolved: [{ toolUseId: "foreign", prompt: "look" }],
    remainingIds: new Set([childId(3)]),
  });
});

it("names a launched child from its summary row before its launch record", () => {
  const launch = (n: number) => ({
    childId: childId(n),
    role: "Launch role",
    typeName: "launch-type",
    stepIndex: n,
    pairedWithInvokeSubagent: true,
  });
  expect(
    mapAntigravityLaunches(
      new Map([
        ["a", launch(1)],
        ["b", launch(2)],
      ]),
      new Map([child(1, { agentName: "native", title: "Title" })]),
    ),
  ).toEqual([
    {
      toolUseId: "a",
      agentId: childId(1),
      agentType: "native",
      description: "Launch role",
    },
    {
      toolUseId: "b",
      agentId: childId(2),
      agentType: "launch-type",
      description: "Launch role",
    },
  ]);
});
