import { expect } from "vitest";
import type { AppContentBlock } from "@yep-anywhere/shared";
import {
  codexCallIdentity,
  isSameCodexCall,
} from "@yep-anywhere/shared/transcript/codexCallIdentity";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type {
  RenderItem,
  ToolCallItem,
} from "@yep-anywhere/shared/transcript/items";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { augmentPersistedSessionMessages } from "../../../server/src/sessions/persisted-augments";
import type { Message as ServerMessage } from "../../../server/src/supervisor/types";
import { TOOL_RESULT_MEDIA_CANDIDATES } from "../../../server/src/media/inlineImageData";
import {
  projectConversationView,
  windowConversationViewItems,
} from "../../src/lib/sessionDetail/conversationView";
import {
  buildSessionDetailRenderItems,
  getDisplayRenderItems,
} from "../../src/lib/sessionDetail/renderItems";
import {
  type SessionAppConfig,
  sessionToolUrls,
  sessionVhostApp,
  unmappedLoopbackPorts,
} from "../../src/lib/sessionVhostApps";
import type { Message } from "../../src/types";

/**
 * A large body whose tag sits past every kept prefix, so a tag that survives
 * trimming proves the body stayed whole.
 */
export function body(tag: string, lines = 60): string {
  return [
    ...Array.from(
      { length: lines - 1 },
      (_, index) => `line ${index} of an output nobody has expanded yet`,
    ),
    `<<${tag}>>`,
  ].join("\n");
}

export function bodyTags(value: unknown): string[] {
  const tags = JSON.stringify(value).matchAll(/<<([\w-]+)>>/g);
  return [...new Set(Array.from(tags, (match) => match[1] ?? ""))].sort();
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const key of Reflect.ownKeys(value))
    deepFreeze((value as Record<PropertyKey, unknown>)[key]);
}

/** What the client receives: augmented after trimming, then serialized. */
async function deliver(messages: readonly object[]): Promise<Message[]> {
  const served = structuredClone(messages) as ServerMessage[];
  await augmentPersistedSessionMessages(served);
  return JSON.parse(JSON.stringify(served)) as Message[];
}

function sources(item: RenderItem) {
  return item.sourceMessages.map((message) => [
    getMessageId(message),
    message.timestamp,
  ]);
}

/** Everything a row shows. A revealed activity row reloads its own body. */
function shownRow(item: RenderItem, revealed: ReadonlySet<string>) {
  if (revealed.has(item.id)) {
    const row = { type: item.type, id: item.id, sources: sources(item) };
    return item.type === "tool_call"
      ? {
          ...row,
          toolName: item.toolName,
          status: item.status,
          isError: item.toolResult?.isError,
          actions: item.displayActions?.length,
        }
      : row;
  }
  return {
    ...item,
    sourceMessages: sources(item),
  };
}

function rewoundGroupSets(messages: readonly Message[]) {
  const groups = new Set(
    messages.flatMap((message) =>
      typeof message.rewoundGroupId === "string"
        ? [message.rewoundGroupId]
        : [],
    ),
  );
  return [
    new Set<string>(),
    ...(groups.size > 1 ? [...groups].map((group) => new Set([group])) : []),
    ...(groups.size > 0 ? [groups] : []),
  ];
}

const VIEW = { nowMs: Date.parse("2026-12-23T12:00:00Z") };

export function conversationViews(messages: Message[], provider: string) {
  const items = buildSessionDetailRenderItems({ messages, provider });
  const views = rewoundGroupSets(messages).flatMap((expandedRewoundGroups) => {
    const display = getDisplayRenderItems(items, {
      thinkingItemsVisible: true,
      expandedRewoundGroups,
    });
    return [1, 2, 50].flatMap((turnLimit) => {
      const window = windowConversationViewItems(display, turnLimit);
      return [true, false].flatMap((active) => {
        const collapsed = projectConversationView(window.items, {
          ...VIEW,
          active,
          mcpAppViews: true,
        });
        const visible = new Set(collapsed.map((item) => item.id));
        const expanded = projectConversationView(window.items, {
          ...VIEW,
          active,
          mcpAppViews: true,
          expandedActivityIds: visible,
        });
        const revealed = new Set(
          expanded.flatMap((item) => (visible.has(item.id) ? [] : [item.id])),
        );
        return [
          { hiddenTurnCount: window.hiddenTurnCount },
          collapsed.map((item) => shownRow(item, new Set())),
          expanded.map((item) => shownRow(item, revealed)),
        ];
      });
    });
  });
  // The view names only the most recent activities, so ask about each alone.
  const labels = items.flatMap((item) =>
    projectConversationView([item], { ...VIEW, active: false }).flatMap(
      (row) =>
        row.type === "conversation_activity"
          ? [
              {
                id: item.id,
                activities: row.tooltipActivities,
              },
            ]
          : [],
    ),
  );
  const collapsed = projectConversationView(items, { ...VIEW, active: false });
  return { items, collapsed, views, labels };
}

export function toolCall(items: readonly RenderItem[], id: string) {
  const item = items.find(
    (candidate): candidate is ToolCallItem =>
      candidate.type === "tool_call" && candidate.id === id,
  );
  if (!item) throw new Error(`No tool call ${id}`);
  return item;
}

function blocks(message: object): AppContentBlock[] {
  const { message: nested, content = nested?.content } = message as Message;
  return Array.isArray(content) ? (content as AppContentBlock[]) : [];
}

/** The links `SessionAppLinks` shows when every port is a session app. */
export function shownAppLinks(
  message: Message,
): [url: string, label: string][] {
  const urls = sessionToolUrls(message);
  const links = new Map<string, string>();
  for (const raw of urls) {
    const app = sessionVhostApp(
      raw,
      {
        vhostPublicRoot: "apps.example.org",
        sessionApps: Object.fromEntries(
          unmappedLoopbackPorts(urls, undefined).map((port) => [
            port,
            { name: `app-${port}`, accessToken: "token" },
          ]),
        ),
      } as SessionAppConfig,
      "https://ya.example.org/",
      "public",
    );
    if (app) links.set(app.url, app.label);
  }
  return [...links];
}

/** A client pairs a trimmed saved Codex call with its complete live copy. */
function expectSameIdentity(source: object, trimmed: object): void {
  const received = JSON.parse(JSON.stringify(trimmed)) as object;
  const complete = blocks(source);
  blocks(received).forEach((block, index) => {
    const before = codexCallIdentity(source, complete[index]!);
    const after = codexCallIdentity(received, block);
    expect(
      before && after ? isSameCodexCall(before, after) : before === after,
    ).toBe(true);
  });
}

/** Trim a normalized window and require the same Conversation View from it. */
export async function expectSameConversationView<T extends object>(
  window: readonly T[],
  provider: string,
) {
  deepFreeze(window);
  const { messages, trimmedMessageIds } = trimConversationBodies(window, {
    hasPendingMedia: (message) =>
      ((message as { [TOOL_RESULT_MEDIA_CANDIDATES]?: unknown[] })[
        TOOL_RESULT_MEDIA_CANDIDATES
      ]?.length ?? 0) > 0,
  });
  expect(messages).toHaveLength(window.length);
  messages.forEach((message, index) => {
    const id = getMessageId(message as Message);
    const trimmed = trimmedMessageIds.has(id ?? "");
    expect(isBodyTrimmed(message)).toBe(trimmed);
    expect(message === window[index]).toBe(!trimmed);
    expectSameIdentity(window[index] as T, message);
  });
  const [full, reduced] = await Promise.all([
    deliver(window),
    deliver(messages),
  ]);
  // App links appear under a summary whose activity is still folded.
  reduced.forEach((message, index) => {
    const complete = full[index] as Message;
    expect(new Set(sessionToolUrls(message))).toEqual(
      new Set(sessionToolUrls(complete)),
    );
    expect(shownAppLinks(message)).toEqual(shownAppLinks(complete));
  });
  const expected = conversationViews(full, provider);
  const actual = conversationViews(reduced, provider);
  expect(actual.labels).toEqual(expected.labels);
  expect(actual.views).toEqual(expected.views);
  return {
    messages,
    trimmedMessageIds,
    full: expected,
    trimmed: actual,
    fullChars: JSON.stringify(window).length,
    trimmedChars: JSON.stringify(messages).length,
  };
}
