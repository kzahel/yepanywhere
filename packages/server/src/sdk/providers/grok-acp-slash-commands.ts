import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type { SlashCommand } from "@yep-anywhere/shared";

export interface GrokCommandInventory {
  commands: SlashCommand[];
}

export function updateCommandInventory(
  notification: SessionNotification,
  inventory: GrokCommandInventory,
): void {
  const update = notification.update;
  if (update.sessionUpdate !== "available_commands_update") {
    return;
  }
  inventory.commands = grokSlashCommands(update.availableCommands);
}

function grokSlashCommands(value: unknown): SlashCommand[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const commands: SlashCommand[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const command = grokSlashCommand(item);
    if (!command || seen.has(command.name)) {
      continue;
    }
    seen.add(command.name);
    commands.push(command);
  }
  return commands;
}

function grokSlashCommand(value: unknown): SlashCommand | null {
  const command = asRecord(value);
  const rawName = stringField(command, "name");
  const name = rawName?.trim().replace(/^\/+/, "");
  if (!name) {
    return null;
  }

  const input = asRecord(command?.input);
  const argumentHint = stringField(input, "hint");
  const providerDetails = grokSlashCommandProviderDetails(
    asRecord(command?._meta),
  );
  return {
    name,
    description: stringField(command, "description") ?? "",
    ...(argumentHint ? { argumentHint } : {}),
    providerDetails,
    invocation: {
      kind: providerDetails.grok?.source === "skill" ? "skill" : "native",
      prefix: "/",
      ...(providerDetails.grok?.source === "skill"
        ? { inventoryState: "current" as const }
        : {}),
    },
  };
}

function grokSlashCommandProviderDetails(
  meta: Record<string, unknown> | undefined,
): NonNullable<SlashCommand["providerDetails"]> {
  const scope = stringField(meta, "scope");
  const path = stringField(meta, "path");
  return {
    grok:
      scope || path
        ? {
            source: "skill",
            ...(scope ? { scope } : {}),
            ...(path ? { path } : {}),
          }
        : { source: "builtin" },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(
  record: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const value = record?.[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
