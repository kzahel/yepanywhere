import type { ArtifactViewerStatus } from "@yep-anywhere/shared";
import { localAppUrls } from "@yep-anywhere/shared/transcript/localAppUrls";
import { trimmedOutputFacts } from "@yep-anywhere/shared/transcript/trimFacts";
import type { Message } from "../types";
import { artifactAudience, isArtifactLink } from "./artifactPreview";
export type SessionAppConfig = ArtifactViewerStatus & {
  accessTokens?: Record<string, string | null>;
  /**
   * Names YA minted for this session's sandboxed loopback servers, by port.
   * An operator row for the same port always wins.
   */
  sessionApps?: Record<number, { name: string; accessToken: string }>;
};

export interface SessionVhostApp {
  sourceUrl: string;
  url: string;
  label: string;
  artifactToken?: string;
}

export interface SessionVhostLinkContext {
  clientUrl: string;
  relayed: boolean;
  force?: boolean;
}

const toolUrls = new WeakMap<Message, string[]>();
const toolResultUrlBlocks = new WeakMap<
  Message,
  Array<{ toolUseId?: string; urls: string[] }>
>();

export interface ToolUseOrigin {
  name: string;
  command?: string;
}

const READ_SEARCH_TOOL_NAMES = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "webfetch",
  "websearch",
  "read_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "search_web",
]);

const SHELL_TOOL_NAMES = new Set(["bash", "exec", "run_command", "shell"]);

const READ_INSPECT_EXECUTABLES = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "cat",
  "tail",
  "head",
  "sed",
  "awk",
  "less",
  "more",
  "nl",
  "jq",
  "ls",
  "find",
  "wc",
  "diff",
  "bat",
  "strings",
  "xxd",
  "od",
  "hexdump",
  "echo",
  "printf",
  "true",
]);

const GIT_READ_SUBCOMMANDS = new Set(["diff", "show", "log", "grep", "status"]);
const SESSIONS_READ_SUBCOMMANDS = new Set(["read", "search", "sql", "list"]);

/** Extract the executable basename and first arg of one shell command segment. */
function parseShellSegment(
  segment: string,
): { exe: string; sub?: string } | undefined {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  // Skip leading env assignments and trivial wrappers (`env`, `command`).
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) ||
      tok === "env" ||
      tok === "command"
    ) {
      i += 1;
      continue;
    }
    break;
  }
  const rawExe = tokens[i];
  if (!rawExe) return undefined;
  const exe =
    rawExe
      .replace(/^['"]|['"]$/g, "")
      .split("/")
      .at(-1)
      ?.toLowerCase() ?? "";
  const sub = tokens[i + 1]?.replace(/^['"]|['"]$/g, "").toLowerCase();
  return exe ? { exe, sub } : undefined;
}

/**
 * True when a shell command consists exclusively of directory changes and
 * read/search/inspection commands (never invoking `ya-artifact` or another
 * non-read command).
 */
function isReadInspectShellCommand(command: string): boolean {
  const segments = command
    .split(/(?:&&|\|\||;|\||\r?\n)/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!segments.length) return false;
  let sawReadCmd = false;
  for (const segment of segments) {
    const parsed = parseShellSegment(segment);
    if (!parsed) continue;
    const { exe, sub } = parsed;
    if (exe === "cd" || exe === "pushd" || exe === "popd") continue;
    if (exe === "ya-artifact") return false;
    if (READ_INSPECT_EXECUTABLES.has(exe)) {
      sawReadCmd = true;
      continue;
    }
    if (exe === "git" && sub && GIT_READ_SUBCOMMANDS.has(sub)) {
      sawReadCmd = true;
      continue;
    }
    if (exe === "sessions" && sub && SESSIONS_READ_SUBCOMMANDS.has(sub)) {
      sawReadCmd = true;
      continue;
    }
    return false;
  }
  return sawReadCmd;
}

/** Map each `tool_use` block id across `messages` to its tool name and shell command. */
export function collectToolUseOrigins(
  messages: readonly Message[],
): Map<string, ToolUseOrigin> {
  const origins = new Map<string, ToolUseOrigin>();
  for (const message of messages) {
    const content = message.message?.content ?? message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block.type !== "tool_use" ||
        typeof block.id !== "string" ||
        typeof block.name !== "string"
      )
        continue;
      const input =
        block.input && typeof block.input === "object"
          ? (block.input as Record<string, unknown>)
          : undefined;
      const command =
        typeof input?.command === "string"
          ? input.command
          : typeof input?.CommandLine === "string"
            ? input.CommandLine
            : typeof input?.cmd === "string"
              ? input.cmd
              : undefined;
      origins.set(block.id, { name: block.name, command });
    }
  }
  return origins;
}

function isArtifactPathnameUrl(raw: string): boolean {
  try {
    return new URL(raw).pathname.startsWith("/a/");
  } catch {
    return false;
  }
}

/**
 * Exclude incidental URLs scraped from read/search tools (or read/grep shell
 * commands printing test fixtures or other sessions' logs).
 */
function shouldSkipToolUrl(
  raw: string,
  origin: ToolUseOrigin | undefined,
): boolean {
  if (!origin) return false;
  const tool = origin.name.trim().toLowerCase();
  if (READ_SEARCH_TOOL_NAMES.has(tool)) return true;
  if (
    SHELL_TOOL_NAMES.has(tool) &&
    isArtifactPathnameUrl(raw) &&
    origin.command &&
    isReadInspectShellCommand(origin.command)
  )
    return true;
  return false;
}

function extractToolResultUrlBlocks(
  message: Message,
): Array<{ toolUseId?: string; urls: string[] }> {
  const cached = toolResultUrlBlocks.get(message);
  if (cached) return cached;
  const content = message.message?.content ?? message.content;
  const blocks: Array<{ toolUseId?: string; urls: string[] }> = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const urls =
        trimmedOutputFacts(message, block)?.appUrls ??
        localAppUrls(block.content);
      if (!urls.length) continue;
      blocks.push({
        toolUseId:
          typeof block.tool_use_id === "string" ? block.tool_use_id : undefined,
        urls,
      });
    }
  }
  toolResultUrlBlocks.set(message, blocks);
  return blocks;
}

/** Discover local app URLs only in tool result text, without rescanning immutable history. */
export function sessionToolUrls(message: Message): string[] {
  const cached = toolUrls.get(message);
  if (cached) return cached;
  const urls = extractToolResultUrlBlocks(message).flatMap(
    (block) => block.urls,
  );
  toolUrls.set(message, urls);
  return urls;
}

/**
 * Discover local app URLs in tool result text while filtering out incidental
 * URLs scraped from read/search tools or read/grep shell commands.
 */
export function sessionToolUrlsWithOrigins(
  message: Message,
  toolUseById: ReadonlyMap<string, ToolUseOrigin>,
): string[] {
  return extractToolResultUrlBlocks(message).flatMap(({ toolUseId, urls }) => {
    const origin = toolUseId ? toolUseById.get(toolUseId) : undefined;
    return origin
      ? urls.filter((raw) => !shouldSkipToolUrl(raw, origin))
      : urls;
  });
}

/** Rewrite a loopback tool URL through the operator's static vhost table. */
export function sessionVhostApp(
  raw: string,
  config: SessionAppConfig | undefined,
  clientUrl: string,
  audience?: "local" | "public",
): SessionVhostApp | undefined {
  // Source templates are not running-app announcements, including saved links.
  if (/\$\{|\$%7b/i.test(raw)) return;
  if (isArtifactLink(raw, config, clientUrl)) {
    const url = new URL(raw);
    return {
      sourceUrl: raw,
      url: url.href,
      label: url.pathname.split("/").at(-1)!,
      artifactToken: url.pathname.split("/")[2],
    };
  }
  if (!config?.vhosts?.length && !config?.sessionApps) return;
  let source: URL;
  try {
    source = new URL(raw);
  } catch {
    return;
  }
  if (
    source.protocol !== "http:" ||
    artifactAudience(source.hostname) !== "local" ||
    source.username ||
    source.password
  )
    return;
  const port = Number(source.port || 80);
  const staticRow = config.vhosts?.find((row) => row.port === port);
  const sessionApp = staticRow ? undefined : config.sessionApps?.[port];
  const row = staticRow ?? (sessionApp && { name: sessionApp.name });
  if (!row) return;
  const client = new URL(clientUrl);
  let target: URL;
  if ((audience ?? artifactAudience(client.hostname)) === "local") {
    if (!config.localOrigin) return;
    target = new URL(config.localOrigin);
    target.hostname = `${row.name}.localhost`;
  } else {
    if (!config.vhostPublicRoot) return;
    target = new URL(`https://${row.name}.${config.vhostPublicRoot}`);
  }
  if (
    target.hostname === client.hostname ||
    (client.protocol === "https:" && target.protocol !== "https:")
  )
    return;
  target.pathname = source.pathname;
  target.search = source.search;
  if (sessionApp) {
    target.searchParams.set("ya_access", sessionApp.accessToken);
  } else {
    const token = config.accessTokens?.[row.name];
    if (config.accessTokens && token === undefined) return;
    if (token) target.searchParams.set("ya_access", token);
  }
  target.hash = source.hash;
  return {
    sourceUrl: raw,
    url: target.href,
    // A minted name means nothing to the reader; the port they printed does.
    label: sessionApp
      ? `${source.host}${source.pathname === "/" ? "" : source.pathname}`
      : `${row.name}${source.pathname === "/" ? "" : source.pathname}`,
  };
}

/**
 * Loopback ports named by tool URLs that no operator row serves: the ports a
 * sandboxed session's own servers may be listening on.
 */
export function unmappedLoopbackPorts(
  urls: readonly string[],
  config: SessionAppConfig | undefined,
): number[] {
  const ports = new Set<number>();
  for (const raw of urls) {
    if (/\$\{|\$%7b/i.test(raw)) continue;
    let source: URL;
    try {
      source = new URL(raw);
    } catch {
      continue;
    }
    if (
      source.protocol !== "http:" ||
      artifactAudience(source.hostname) !== "local" ||
      source.hostname.endsWith(".localhost") ||
      source.username ||
      source.password
    )
      continue;
    const port = Number(source.port || 80);
    if (!config?.vhosts?.some((row) => row.port === port)) ports.add(port);
  }
  return [...ports];
}

/**
 * Whether transcript link rewriting can change any destination on this page:
 * a public root is configured, and the page is a public relay page, the
 * operator chose "always", or an explicit copy action forces it.
 */
export function sessionLocalhostRewriteApplies(
  config: SessionAppConfig | undefined,
  context: SessionVhostLinkContext,
): boolean {
  if (!config?.vhostPublicRoot) return false;
  if (context.force || config.alwaysRewriteVhostLinks) return true;
  if (!context.relayed) return false;
  try {
    return artifactAudience(new URL(context.clientUrl).hostname) === "public";
  } catch {
    return false;
  }
}

/** Rewrite a name.localhost URL through the configured public wildcard root. */
export function rewriteSessionLocalhostHref(
  raw: string,
  config: SessionAppConfig | undefined,
  context: SessionVhostLinkContext,
): string {
  if (
    !config?.vhostPublicRoot ||
    !sessionLocalhostRewriteApplies(config, context)
  )
    return raw;
  let source: URL;
  try {
    source = new URL(raw, context.clientUrl);
  } catch {
    return raw;
  }
  if (
    !["http:", "https:"].includes(source.protocol) ||
    source.username ||
    source.password ||
    !source.hostname.endsWith(".localhost")
  )
    return raw;
  const name = source.hostname.slice(0, -".localhost".length);
  if (!name) return raw;
  const configuredVhost = config.vhosts?.some((row) => row.name === name);
  const token = configuredVhost ? config.accessTokens?.[name] : undefined;
  if (configuredVhost && config.accessTokens && token === undefined) return raw;
  const target = new URL(`https://${name}.${config.vhostPublicRoot}`);
  target.pathname = source.pathname;
  target.search = source.search;
  if (token) target.searchParams.set("ya_access", token);
  target.hash = source.hash;
  return target.href;
}

/**
 * Public URL for an explicit "Copy public URL", independent of the automatic
 * rewrite choice: a forced localhost mapping, else a link already under the
 * public root. Undefined when no public destination exists.
 */
export function publicSessionLocalhostHref(
  raw: string,
  config: SessionAppConfig | undefined,
  context: SessionVhostLinkContext,
): string | undefined {
  if (!config?.vhostPublicRoot) return undefined;
  const rewritten = rewriteSessionLocalhostHref(raw, config, {
    ...context,
    force: true,
  });
  if (rewritten !== raw) return rewritten;
  try {
    const target = new URL(raw);
    if (target.hostname.endsWith(`.${config.vhostPublicRoot}`))
      return target.href;
  } catch {
    return undefined;
  }
  return undefined;
}
