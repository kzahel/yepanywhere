import {
  ALL_PROVIDERS,
  type LaunchModelNames,
  type ProviderName,
} from "@yep-anywhere/shared";

/** One `name = provider model` per line, as the settings field shows it. */
export function formatLaunchModelNames(names: LaunchModelNames = {}): string {
  return Object.entries(names)
    .map(([name, { provider, model }]) =>
      `${name} = ${provider} ${model ?? ""}`.trimEnd(),
    )
    .join("\n");
}

/** The names in the text, or the number of the first line that has none. */
export function parseLaunchModelNamesText(
  text: string,
): { names: LaunchModelNames } | { badLine: number } {
  const names = new Map<string, LaunchModelNames[string]>();
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const [, name, provider, model] =
      /^\s*([a-z0-9][a-z0-9._-]{0,63})\s*=\s*(\S+)(?:\s+(\S+))?\s*$/i.exec(
        line,
      ) ?? [];
    const key = name?.toLowerCase();
    if (
      !key ||
      names.has(key) ||
      !ALL_PROVIDERS.includes(provider as ProviderName)
    )
      return { badLine: index + 1 };
    names.set(key, {
      provider: provider as ProviderName,
      ...(model ? { model } : {}),
    });
  }
  return { names: Object.fromEntries(names) };
}
