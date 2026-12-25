import { RENDEZ_DELIVERIES, type RendezDelivery } from "@yep-anywhere/shared";
import { isAbsolute } from "node:path";

export interface RendezSettings {
  enabled: boolean;
  projects: Record<string, boolean>;
  windowMs?: number;
  maxPerWindow?: number;
  /** Absent means "auto". */
  delivery?: RendezDelivery;
}

export function parseRendezSettings(value: unknown): RendezSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("rendez must be an object");
  }
  const fields = value as Record<string, unknown>;
  if (
    typeof fields.enabled !== "boolean" ||
    !fields.projects ||
    typeof fields.projects !== "object" ||
    Array.isArray(fields.projects)
  ) {
    throw new Error("rendez requires enabled and a projects map");
  }
  const projects = Object.entries(fields.projects);
  for (const [name, maximum] of [
    ["windowMs", 60000],
    ["maxPerWindow", 1000],
  ] as const) {
    const value = fields[name];
    if (
      value !== undefined &&
      (typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > maximum)
    ) {
      throw new Error(`rendez.${name} must be an integer from 1 to ${maximum}`);
    }
  }
  if (
    projects.length > 128 ||
    projects.some(
      ([path, enabled]) => !isAbsolute(path) || typeof enabled !== "boolean",
    )
  ) {
    throw new Error(
      "rendez.projects requires at most 128 absolute paths with boolean overrides",
    );
  }
  if (
    fields.delivery !== undefined &&
    !RENDEZ_DELIVERIES.includes(fields.delivery as RendezDelivery)
  ) {
    throw new Error(`rendez.delivery must be one of ${RENDEZ_DELIVERIES}`);
  }
  return {
    enabled: fields.enabled,
    projects: Object.fromEntries(projects) as Record<string, boolean>,
    windowMs: (fields.windowMs as number | undefined) ?? 1000,
    maxPerWindow: (fields.maxPerWindow as number | undefined) ?? 10,
    delivery: (fields.delivery as RendezDelivery | undefined) ?? "auto",
  };
}
