export function isRouterId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 200 &&
    !/\p{Cc}/u.test(value)
  );
}

interface RouterLaunchSelection {
  routerId?: unknown;
  routerPoolId?: unknown;
  routerAccountId?: unknown;
}

export function routerIdError(
  selection?: RouterLaunchSelection,
): string | undefined {
  if (selection?.routerId === undefined) return undefined;
  if (!isRouterId(selection.routerId)) return "Invalid routerId";
  if (!selection.routerPoolId && !selection.routerAccountId)
    return "routerId requires routerPoolId or routerAccountId";
  return undefined;
}

export function validateRouterLaunchSelection(
  selection?: RouterLaunchSelection,
): boolean {
  const error = routerIdError(selection);
  if (error) throw new Error(error);
  return Boolean(selection?.routerPoolId || selection?.routerAccountId);
}
