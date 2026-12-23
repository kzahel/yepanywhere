import type { CodexSessionEntry } from "@yep-anywhere/shared";

/** One `SubAgentActivity` item, as the session that reported it names it. */
export interface CodexSubagentActivity {
  /** The parent's call for `started`, `interacted` and `interrupted`. */
  id: string;
  kind: string;
  childId: string;
  /** The child's path among its session's agents, such as `/root/review`. */
  path: string;
  /** What the child runs on, as `started` reports it. */
  model?: string;
  /** The current persisted form; older rows are identified by position. */
  hasOwnId?: boolean;
}

/** The started child that a `spawn_agent` call's own answer leaves out. */
export type CodexStartedChild = Pick<
  CodexSubagentActivity,
  "childId" | "path" | "model"
>;

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

function agentName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? "";
}

/** A persisted activity, in its current form or that of older rollouts. */
export function persistedSubagentActivity(
  entry: CodexSessionEntry | undefined,
): CodexSubagentActivity | null {
  if (entry?.type !== "event_msg") return null;
  // Discovery reads raw lines, which no schema has checked.
  const payload = entry.payload as Record<string, unknown> | undefined;
  const item =
    payload?.type === "item_completed"
      ? (payload.item as Record<string, unknown> | null | undefined)
      : payload?.type === "sub_agent_activity"
        ? payload
        : null;
  if (!item || (item !== payload && item.type !== "SubAgentActivity"))
    return null;
  return {
    id: text(item.id) || text(item.event_id),
    kind: text(item.kind),
    childId: text(item.agent_thread_id),
    path: text(item.agent_path),
    model: text(item.model) || undefined,
    hasOwnId: item !== payload,
  };
}

/** Let the call's answer, which follows, name the child as the live one does. */
export function noteStartedChild(
  activity: CodexSubagentActivity | null,
  calls: ReadonlyMap<string, { startedChild?: CodexStartedChild }>,
): void {
  const call = activity?.kind === "started" && calls.get(activity.id);
  if (call && activity.childId) call.startedChild = activity;
}

/**
 * An interruption is the one activity told in words. The launch row covers
 * the others: its status follows the child from start to end.
 */
export function subagentNotice(
  { id, kind, childId, path }: CodexSubagentActivity,
  turnId: string | undefined,
) {
  if (kind !== "interrupted") return null;
  const name = agentName(path);
  return {
    // The interrupting call has this id itself.
    ...(id && turnId ? { uuid: `${id}-${turnId}` } : {}),
    type: "system" as const,
    subtype: "subagent_activity",
    content: `Subagent interrupted${name && `: ${name}`}`,
    codexSubagentKind: kind,
    codexSubagentThreadId: childId,
    codexSubagentPath: path,
  };
}

/** The same notice on reload; older rows keep their positional id. */
export function persistedSubagentNotice(
  entry: CodexSessionEntry & { timestamp: string },
  positionalId: string,
) {
  const activity = persistedSubagentActivity(entry);
  const turnId = text((entry.payload as { turn_id?: unknown }).turn_id);
  const notice = activity && subagentNotice(activity, turnId);
  return (
    notice && { uuid: positionalId, ...notice, timestamp: entry.timestamp }
  );
}

/** What a launch answered, with the child's own id and model. */
export function launchResult(
  { childId, path, model }: CodexStartedChild,
  answer?: unknown,
): Record<string, unknown> {
  return {
    ...(path ? { task_name: path } : {}),
    ...(model ? { model } : {}),
    ...(answer && typeof answer === "object" && !Array.isArray(answer)
      ? answer
      : {}),
    ...(childId ? { agent_id: childId } : {}),
  };
}

/**
 * The live `spawn_agent` call. Codex streams neither the call nor its answer,
 * only that the child started. That names the call, so the persisted messages
 * have these ids and replace these in place.
 */
export function liveLaunchMessages(
  { id, childId, path, model }: CodexSubagentActivity,
  answered: boolean,
) {
  const name = agentName(path);
  const result = launchResult({ childId, path, model });
  return [
    {
      type: "assistant" as const,
      uuid: id,
      message: {
        role: "assistant" as const,
        content: [
          {
            type: "tool_use",
            id,
            name: "spawn_agent",
            input: name ? { task_name: name } : {},
          },
        ],
      },
    },
    ...(answered
      ? [
          {
            type: "user" as const,
            uuid: `${id}-result`,
            message: {
              role: "user" as const,
              content: [
                {
                  type: "tool_result",
                  tool_use_id: id,
                  content: JSON.stringify({ task_name: path }),
                },
              ],
            },
            toolUseResult: result,
          },
        ]
      : []),
  ];
}
