import type { ProviderSubscriptionUsageWindow } from "@yep-anywhere/shared";

/** Whole percent used, with `~` when YA estimated it. */
export function formatUsedPercent({
  usedPercent,
  estimated,
}: ProviderSubscriptionUsageWindow): string {
  return `${estimated ? "~" : ""}${Math.round(usedPercent)}`;
}
