export function codexWebSearchBlock(
  {
    id,
    name = "WebSearch",
    action,
    query,
  }: {
    id: string;
    name?: string;
    action?: unknown;
    query?: unknown;
  },
  completed: boolean,
) {
  const record =
    action && typeof action === "object"
      ? (action as Record<string, unknown>)
      : undefined;
  const actionType = record?.type;
  const actionInput =
    actionType === "search" ||
    actionType === "open_page" ||
    actionType === "openPage" ||
    actionType === "find_in_page" ||
    actionType === "findInPage"
      ? {
          action: {
            ...record,
            type:
              actionType === "openPage"
                ? "open_page"
                : actionType === "findInPage"
                  ? "find_in_page"
                  : actionType,
          },
        }
      : undefined;
  const actionQuery = actionType === "search" ? record?.query : record?.url;
  const legacyQuery = typeof actionQuery === "string" ? actionQuery : query;
  const input = actionInput
    ? {
        ...actionInput,
        query: typeof legacyQuery === "string" ? legacyQuery : "",
      }
    : typeof query === "string" && query.trim()
      ? { query }
      : { action: { type: "other" }, query: "" };

  return {
    type: "tool_use" as const,
    id,
    name,
    input,
    ...(completed ? { _completedWithoutResult: true as const } : {}),
  };
}
