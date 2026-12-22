/**
 * Publish configured model services to pi's model registry.
 *
 * The Claude and Codex exports each write a YA-owned file that the CLI loads on
 * request (`claude --settings`, `codex -p`), so the user's own configuration is
 * never touched. pi has no such per-launch override: `ModelConfig.load()` reads
 * exactly one file, `<agent dir>/models.json`, and `PI_CODING_AGENT_DIR` moves
 * the whole agent directory — auth, sessions and settings with it — rather than
 * the model registry alone. Verified against installed Pi 0.85.1.
 *
 * So this export merges into the user's file, which is the deliberate exception
 * to "YA never rewrites a CLI's own settings file" recorded in
 * `topics/gateway-services.md`. Ownership is by provider id: every provider
 * named `ya-<service id>` belongs to YA and is rewritten or removed with the
 * services list, and every other key in the file is preserved. The file is
 * copied to `models.json.ya-backup` once before the first rewrite, because a
 * hand-maintained registry is not otherwise recoverable.
 */

import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  builtInGatewayModelEffort,
  EFFORT_LEVEL_ORDER,
  gatewayServiceDisplayName,
  piProviderName,
  type EffortLevel,
  type GatewayService,
  type ModelInfo,
} from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";

/** Provider ids under YA's control, as written into the user's registry. */
const PI_PROVIDER_PREFIX = "ya-";

/** pi's wire name for an OpenAI-compatible chat endpoint. */
const PI_OPENAI_API = "openai-completions";

/**
 * Output limit for a reasoning model when neither the service nor its catalog
 * states one. Thinking counts against the limit, and pi's own 16,384 can end a
 * turn mid-thought with no answer and no tool call. The settings hint
 * `providersGatewayServiceOutputHint` names this figure.
 */
const DEFAULT_REASONING_OUTPUT_TOKENS = 32_768;

/**
 * pi thinking level to the `reasoning_effort` it sends; `null` withholds the
 * level. An absent `off` stays selectable and sends no effort at all.
 */
type PiThinkingLevelMap = Partial<
  Record<"off" | "minimal" | EffortLevel, string | null>
>;

/** What pi needs to know about one model to offer it. */
interface PiModelEntry {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: PiThinkingLevelMap;
  input: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

interface PiProviderEntry {
  baseUrl: string;
  api: string;
  apiKey: string;
  models: PiModelEntry[];
}

interface PiModelsConfig {
  providers?: Record<string, unknown>;
  [key: string]: unknown;
}

/** pi's agent directory, honoring the same override pi itself reads. */
export function piAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (configured?.trim()) {
    const path = configured.trim();
    return path.startsWith("~")
      ? join(homedir(), path.slice(1).replace(/^[/\\]/u, ""))
      : path;
  }
  return join(homedir(), ".pi", "agent");
}

export function piModelsJsonPath(agentDir: string = piAgentDir()): string {
  return join(agentDir, "models.json");
}

/**
 * pi's level map for a model that accepts exactly `levels`.
 *
 * Every level is stated because pi's defaults differ by level: an unmapped
 * `medium` is offered and sent, while an unmapped `xhigh` or `max` is hidden.
 * `off` is mapped only for a family known to accept "none". For any other model
 * the catalog does not say whether thinking can be turned off, so pi is left to
 * send no effort rather than a value the endpoint may refuse.
 */
function piThinkingLevelMap(
  modelId: string,
  levels: readonly EffortLevel[],
): PiThinkingLevelMap {
  const map: PiThinkingLevelMap = {};
  if (builtInGatewayModelEffort(modelId)?.noThinking) map.off = "none";
  map.minimal = null;
  for (const level of EFFORT_LEVEL_ORDER) {
    map[level] = levels.includes(level) ? level : null;
  }
  return map;
}

/** At most half the window, so a small one still has room for a prompt. */
function defaultReasoningOutputTokens(contextWindow?: number): number {
  return contextWindow
    ? Math.min(DEFAULT_REASONING_OUTPUT_TOKENS, Math.ceil(contextWindow / 2))
    : DEFAULT_REASONING_OUTPUT_TOKENS;
}

/**
 * A key as pi must read it to send it unchanged. pi runs a value starting with
 * `!` as a shell command and expands `$NAME`; `$!` and `$$` are its escapes.
 */
function piLiteral(value: string): string {
  return value.replaceAll("$", "$$$$").replace(/^!/u, "$$!");
}

/** Where a service is and how to authenticate to it, known without a catalog. */
function piProviderConnection(
  service: GatewayService,
): Pick<PiProviderEntry, "baseUrl" | "api" | "apiKey"> {
  return {
    baseUrl: `${service.url.replace(/\/+$/u, "")}/v1`,
    api: PI_OPENAI_API,
    // A local server that checks no key ignores this placeholder.
    apiKey: service.apiKey ? piLiteral(service.apiKey) : "none",
  };
}

/**
 * One service's provider entry, or undefined when there is nothing to offer.
 *
 * A service whose catalog has not been read yet contributes no models. Writing
 * it as an empty provider would hide the models pi already knew about, so the
 * caller keeps the previous entry instead.
 */
export function piProviderEntry(
  service: GatewayService,
  models: readonly ModelInfo[],
): PiProviderEntry | undefined {
  if (models.length === 0) return undefined;
  const where = gatewayServiceDisplayName(service);
  return {
    ...piProviderConnection(service),
    models: models.map((model) => {
      const vision =
        service.supportsVision ?? model.inputModalities?.includes("image");
      const levels = model.supportedEffortLevels ?? [];
      const reasoning = levels.length > 0;
      const maxTokens =
        service.maxOutputTokens ??
        model.maxOutputTokens ??
        (reasoning
          ? defaultReasoningOutputTokens(model.contextWindow)
          : undefined);
      return {
        id: model.id,
        name: `${model.name} (${where})`,
        reasoning,
        ...(reasoning
          ? { thinkingLevelMap: piThinkingLevelMap(model.id, levels) }
          : {}),
        input: vision ? ["text", "image"] : ["text"],
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(maxTokens === undefined ? {} : { maxTokens }),
      };
    }),
  };
}

/**
 * The registry as it should stand, given the one on disk.
 *
 * Returns undefined when nothing would change, so an unchanged export never
 * rewrites a file the user may be editing.
 */
export function mergedPiModelsConfig(
  existing: PiModelsConfig,
  owned: ReadonlyMap<string, PiProviderEntry>,
): PiModelsConfig | undefined {
  const providers: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(existing.providers ?? {})) {
    if (id.startsWith(PI_PROVIDER_PREFIX)) continue;
    providers[id] = entry;
  }
  for (const [id, entry] of owned) providers[id] = entry;

  const next: PiModelsConfig = { ...existing, providers };
  return JSON.stringify(next) === JSON.stringify(existing) ? undefined : next;
}

/** The registry's text, or undefined when pi has none yet. */
async function readPiRegistryText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The registry as a plain JSON object, or undefined when it is not one.
 *
 * pi reads this file as JSON with comments; JSON.parse does not. A file YA
 * cannot read as plain JSON is left alone rather than rewritten from a guess.
 */
function parsePiModelsConfig(raw: string): PiModelsConfig | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PiModelsConfig;
    }
  } catch {
    // Reported by the caller, which knows whether YA had anything to change.
  }
  return undefined;
}

async function writeAtomic(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Keep the registry as it was before YA first touched it. */
async function backUpOnce(path: string): Promise<void> {
  // COPYFILE_EXCL makes this a one-time copy: a backup already taken is the
  // user's own file, and must not be replaced by a state YA itself wrote.
  await copyFile(path, `${path}.ya-backup`, constants.COPYFILE_EXCL).catch(
    () => undefined,
  );
}

/**
 * Say why pi's registry was left as it is.
 *
 * Only worth a warning when YA had something to write or withdraw; an
 * unreadable registry that YA was never going to change is not the user's
 * problem to hear about on every start.
 */
function reportUnusablePiRegistry(
  path: string,
  relevant: boolean,
  error?: unknown,
): void {
  const log = getLogger();
  const message =
    "Left pi's model registry unchanged: YA cannot read it or parse it as plain JSON";
  if (relevant) log.warn({ error, path }, message);
  else log.debug({ error, path }, message);
}

/** What the last export knew, so a later catalog read can refresh it. */
let lastExport: {
  enabled: boolean;
  services: readonly GatewayService[];
} = { enabled: false, services: [] };

export interface PiModelExportResult {
  path: string;
  providers: string[];
  changed: boolean;
}

export async function syncPiModelExport(options: {
  services: readonly GatewayService[];
  enabled: boolean;
  /** Models per service id, from the most recent catalog reads. */
  models: ReadonlyMap<string, readonly ModelInfo[]>;
  agentDir?: string;
}): Promise<PiModelExportResult> {
  lastExport = { enabled: options.enabled, services: options.services };
  const path = piModelsJsonPath(options.agentDir ?? piAgentDir());
  const unchanged = { path, providers: [], changed: false };

  let raw: string | undefined;
  try {
    raw = await readPiRegistryText(path);
  } catch (error) {
    reportUnusablePiRegistry(path, options.enabled, error);
    return unchanged;
  }
  // With the export off there is only YA's own providers to withdraw, and a
  // registry that names none needs no parse, so a pi user who never enabled
  // the export is unaffected by what pi alone accepts in the file.
  if (!options.enabled && !raw?.includes(`"${PI_PROVIDER_PREFIX}`)) {
    return unchanged;
  }
  const existing = raw === undefined ? {} : parsePiModelsConfig(raw);
  if (!existing) {
    reportUnusablePiRegistry(path, true);
    return unchanged;
  }
  const owned = new Map<string, PiProviderEntry>();

  if (options.enabled) {
    for (const service of options.services) {
      if (!service.enabled || !service.url) continue;
      const id = piProviderName(service);
      const entry = piProviderEntry(
        service,
        options.models.get(service.id) ?? [],
      );
      // An unread catalog keeps the models pi was already told, so a restart
      // before the first read does not empty a working registry. The address
      // and key are configuration, so a changed or cleared key applies now.
      const previous = existing.providers?.[id];
      if (entry) owned.set(id, entry);
      else if (previous)
        owned.set(id, {
          ...(previous as PiProviderEntry),
          ...piProviderConnection(service),
        });
    }
  }

  const next = mergedPiModelsConfig(existing, owned);
  if (!next) return { path, providers: [...owned.keys()], changed: false };

  try {
    // A freshly installed pi has not created its agent directory yet.
    await mkdir(dirname(path), { recursive: true });
    await backUpOnce(path);
    await writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    getLogger().warn(
      { error, path },
      "Could not export model services to pi's registry",
    );
    return { path, providers: [...owned.keys()], changed: false };
  }
  return { path, providers: [...owned.keys()], changed: true };
}

/**
 * Re-export after a catalog read, using the services the last export saw.
 *
 * The models are only known once an endpoint has answered, which is usually
 * after the settings that configured it were applied.
 */
export async function refreshPiModelExport(
  models: ReadonlyMap<string, readonly ModelInfo[]>,
): Promise<void> {
  if (!lastExport.enabled) return;
  await syncPiModelExport({ ...lastExport, models });
}
