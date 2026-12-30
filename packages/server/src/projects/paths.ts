/**
 * Project Path Utilities
 *
 * This module handles the different path encoding schemes used in Claude's
 * session storage. There are TWO different encodings to be aware of:
 *
 * ## 1. Project ID (used in URLs/API)
 *
 * The `projectId` is a **base64url** encoding of the absolute project path.
 * Example: `/home/user/my-project` → `L2hvbWUvdXNlci9teS1wcm9qZWN0`
 *
 * This encoding is:
 * - Reversible via `decodeProjectId()`
 * - URL-safe (no special characters)
 * - Used in API routes and client URLs
 *
 * ## 2. Directory Names (in ~/.claude/projects/)
 *
 * Session files are stored in directories with **non-alphanumeric-to-hyphen** encoding.
 * Example: `/home/user/my-project` → `-home-user-my-project`
 *
 * The directory structure is:
 * ```
 * ~/.claude/projects/
 *   ├── -home-user-project/              # Direct encoding (no hostname)
 *   │   └── session-123.jsonl
 *   └── hostname/                        # With hostname prefix
 *       └── -home-user-project/
 *           └── session-456.jsonl
 * ```
 *
 * ## Why Two Encodings?
 *
 * The native directory encoding is **LOSSY** - you cannot reliably decode it
 * back to the original path because hyphens in the original path create
 * ambiguity:
 *
 * Directory: `-home-user-name-my-project`
 * Could be:  `/home/user-name/my-project`
 *       or:  `/home/user/name-my-project`
 *       or:  `/home/user/name/my-project`
 *
 * ## The Solution: Read CWD from Session Files
 *
 * Instead of decoding directory names, we read the actual project path from
 * the `cwd` field in session JSONL files. This is reliable because the Claude
 * SDK writes the working directory to session files when they're created.
 *
 * `ProjectScanner.getProjectDirInfo()` prefers a cwd whose native encoding
 * matches the folder, retaining the first readable cwd as a fallback.
 *
 * ## Best Practices
 *
 * 1. Always use `Project.path` for the absolute path - never try to decode
 *    directory names.
 * 2. Use `projectId` (base64url) for API calls and URLs.
 * 3. Use `Project.sessionDir` to access the session files directory.
 * 4. Use `getSessionFilePath()` to construct paths to specific session files.
 */

import { realpathSync } from "node:fs";
import { type FileHandle, mkdir, open, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { readJsonlRecordStringField } from "../utils/jsonl-string-field.js";
import { stripBom } from "../utils/jsonl.js";

/** Check if a path is absolute (works for both Unix and Windows paths). */
export function isAbsolutePath(p: string): boolean {
  return isAbsolute(p);
}

/** Whether a project's folder is on disk now, following links to it. */
export async function isProjectFolder(projectPath: string): Promise<boolean> {
  try {
    return (await stat(projectPath)).isDirectory();
  } catch {
    return false;
  }
}

/** The root directory where Claude stores project sessions */
const CLAUDE_DIR =
  process.env.CLAUDE_SESSIONS_DIR?.replace(
    new RegExp(`\\${sep}projects$`),
    "",
  ) ??
  process.env.CLAUDE_CONFIG_DIR ??
  join(homedir(), ".claude");
export const CLAUDE_PROJECTS_DIR =
  process.env.CLAUDE_SESSIONS_DIR ?? join(CLAUDE_DIR, "projects");
function realPathOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
/**
 * Resolve the temp dir so the project path matches the cwd providers record.
 * macOS tmpdir() is under the /var symlink, but Claude stores /private/var;
 * two spellings would bind one transcript to two project ids.
 */
export const DETACHED_PROJECT_PATH = join(
  realPathOrSame(tmpdir()),
  "yep-anywhere-no-project",
);
const DETACHED_PROJECT_NAME = "No project";

/** Stable private workspace; never grants access to the shared detached root. */
export function limitedDetachedProjectPath(username: string): string {
  return join(
    DETACHED_PROJECT_PATH,
    "users",
    Buffer.from(username).toString("base64url"),
  );
}

/** Root for Grok Build sessions (persistent across restarts, similar to Codex) */
const GROK_DIR =
  process.env.GROK_SESSIONS_DIR?.replace(new RegExp(`\\${sep}sessions$`), "") ??
  join(homedir(), ".grok");
export const GROK_SESSIONS_DIR =
  process.env.GROK_SESSIONS_DIR ?? join(GROK_DIR, "sessions");

export const COPILOT_SESSIONS_DIR =
  process.env.COPILOT_SESSIONS_DIR ??
  join(homedir(), ".copilot", "session-state");

/** Session-scoped Grok media roots YA may materialize (images + videos). */
export function grokSessionMediaRoots(
  sessionsDir: string,
  projectPath: string,
  sessionId: string,
): string[] {
  const sessionDir = join(
    sessionsDir,
    encodeURIComponent(projectPath),
    sessionId,
  );
  return [join(sessionDir, "images"), join(sessionDir, "videos")];
}

/** Root for pi sessions (append-only JSONL, persistent across restarts) */
const PI_DIR =
  process.env.PI_SESSIONS_DIR?.replace(new RegExp(`\\${sep}sessions$`), "") ??
  join(homedir(), ".pi", "agent");
export const PI_SESSIONS_DIR =
  process.env.PI_SESSIONS_DIR ?? join(PI_DIR, "sessions");

/**
 * Encode an absolute project path to a projectId (base64url).
 * This is reversible via `decodeProjectId()`.
 *
 * @example
 * encodeProjectId("/home/user/my-project")
 * // => "L2hvbWUvdXNlci9teS1wcm9qZWN0"
 */
export function encodeProjectId(path: string): UrlProjectId {
  return Buffer.from(path).toString("base64url") as UrlProjectId;
}

/**
 * Decode a projectId back to an absolute project path.
 *
 * @example
 * decodeProjectId("L2hvbWUvdXNlci9teS1wcm9qZWN0")
 * // => "/home/user/my-project"
 */
export function decodeProjectId(id: UrlProjectId): string {
  return Buffer.from(id, "base64url").toString("utf-8");
}

/** Read once: a project list asks about every one of its paths. */
const TEMPORARY_ROOTS = [
  ...new Set(
    [tmpdir(), ...(sep === "/" ? ["/tmp", "/var/tmp"] : [])].flatMap((root) => [
      root,
      realPathOrSame(root),
    ]),
  ),
].map((root) => (root.endsWith(sep) ? root : root + sep));

/** Whether a path is strictly inside a system temporary directory. */
export function isTemporaryPath(path: string): boolean {
  return TEMPORARY_ROOTS.some(
    (root) => path.startsWith(root) && path.length > root.length,
  );
}

/**
 * Whether nothing is at this path. An unreadable or unreachable path is not
 * known to be gone.
 */
export async function isPathGone(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export function isDetachedProjectPath(projectPath: string): boolean {
  // A backslash is a literal filename character on POSIX.
  const windows = sep === "\\";
  const path = windows ? canonicalizeProjectPath(projectPath) : projectPath;
  const root = windows
    ? canonicalizeProjectPath(DETACHED_PROJECT_PATH)
    : DETACHED_PROJECT_PATH;
  const name = basename(path);
  return (
    path === root ||
    (dirname(path) === root + "/users" && name !== "." && name !== "..")
  );
}

export async function ensureDetachedProjectDirectory(
  projectPath: string,
): Promise<boolean> {
  if (!isDetachedProjectPath(projectPath)) return false;
  await mkdir(projectPath, { recursive: true, mode: 0o700 });
  return true;
}

/**
 * Get the name (basename) of a project from its path.
 *
 * @example
 * getProjectName("/home/user/my-project")
 * // => "my-project"
 */
export function getProjectName(projectPath: string): string {
  return isDetachedProjectPath(projectPath)
    ? DETACHED_PROJECT_NAME
    : basename(projectPath);
}

/**
 * Names a project for display: the user's chosen project name when one is
 * stored, else {@link getProjectName}. `ProjectMetadataService` owns the
 * chosen name, so surfaces that name a project take this rather than calling
 * {@link getProjectName} on its path.
 */
export type ProjectDisplayNameResolver = (projectPath: string) => string;

/**
 * Canonicalize a project path for identity comparisons.
 *
 * This keeps the path semantically the same while normalizing Windows-only
 * variations that otherwise create duplicate project records:
 * - backslashes vs forward slashes
 * - lowercase vs uppercase drive letters
 *
 * Outside Windows a backslash belongs to a folder's name, so a path that
 * starts with `/` keeps it: `/a/b\c` and `/a/b/c` are two folders.
 */
export function canonicalizeProjectPath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32" && path.startsWith("/")) return path;
  const normalized = path.replace(/\\/g, "/");
  return normalized.replace(/^([a-z]):/, (_match, drive: string) => {
    return `${drive.toUpperCase()}:`;
  });
}

function isWindowsProjectPath(path: string): boolean {
  return /^[a-zA-Z]:\//.test(path) || /^\/\/[^/]+\/[^/]+(?:\/|$)/.test(path);
}

/**
 * Return the internal identity key used for project membership comparisons.
 *
 * Windows drive paths are case-insensitive in the common Win32 path model, so
 * path spellings that differ only by casing should not create separate YA
 * projects. POSIX/WSL-style paths remain case-sensitive.
 */
export function getProjectIdentityKey(path: string): string {
  const normalized = canonicalizeProjectPath(path);
  return isWindowsProjectPath(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Whether two paths spell one folder on this host. Unlike the identity key,
 * this keeps a backslash in a macOS or Linux folder name apart from a `/`.
 */
export function isSameFolderPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32"
    ? getProjectIdentityKey(left) === getProjectIdentityKey(right)
    : resolve(left) === resolve(right);
}

/**
 * Normalize a project path for cross-machine deduplication.
 *
 * Strips OS-specific home directory prefixes so the same project
 * on different machines (macOS vs Linux) merges into one entry.
 *
 * @example
 * normalizeProjectPathForDedup("/Users/kgraehl/dotfiles")  // => "kgraehl/dotfiles"
 * normalizeProjectPathForDedup("/home/kgraehl/dotfiles")   // => "kgraehl/dotfiles"
 * normalizeProjectPathForDedup("/root/dotfiles")           // => "root/dotfiles"
 * normalizeProjectPathForDedup("/opt/shared/project")      // => "/opt/shared/project"
 */
export function normalizeProjectPathForDedup(path: string): string {
  const normalized = canonicalizeProjectPath(path);
  const caseInsensitive = isWindowsProjectPath(normalized);
  // Unix: /Users/kgraehl/dotfiles or /home/kgraehl/dotfiles
  const unixMatch = normalized.match(/^\/(?:Users|home)\/(.+)$/);
  if (unixMatch?.[1]) return unixMatch[1];
  // Windows: C:/Users/kgraehl/dotfiles (after backslash normalization)
  const winMatch = normalized.match(/^[a-zA-Z]:\/(?:Users|home)\/(.+)$/i);
  if (winMatch?.[1]) {
    return caseInsensitive ? winMatch[1].toLowerCase() : winMatch[1];
  }
  const rootMatch = normalized.match(/^\/root\/(.+)$/);
  if (rootMatch?.[1]) return `root/${rootMatch[1]}`;
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * Get the full path to a session file.
 *
 * @param sessionDir - The project's session directory (Project.sessionDir)
 * @param sessionId - The session ID (filename without .jsonl)
 *
 * @example
 * getSessionFilePath("/home/user/.claude/projects/-home-user-proj", "abc123")
 * // => "/home/user/.claude/projects/-home-user-proj/abc123.jsonl"
 */
export function getSessionFilePath(
  sessionDir: string,
  sessionId: string,
): string {
  return join(sessionDir, `${sessionId}.jsonl`);
}

/**
 * Extract the session ID from a file path.
 * Works with both absolute paths and relative paths.
 *
 * @example
 * getSessionIdFromPath("/path/to/projects/xxx/my-session.jsonl")
 * // => "my-session"
 *
 * getSessionIdFromPath("projects/xxx/my-session.jsonl")
 * // => "my-session"
 */
export function getSessionIdFromPath(filePath: string): string | null {
  const match = filePath.match(/([^/\\]+)\.jsonl$/);
  return match?.[1] ?? null;
}

const CWD_SCAN_CHUNK_BYTES = 8192;
const CWD_SCAN_PREFIX_BYTES = 256 * 1024;
/** Hard stop, about the largest request a user record can hold inline. */
const CWD_SCAN_MAX_BYTES = 32 * 1024 * 1024;

function extractCwdFromJsonLine(line: string): string | null {
  const trimmed = stripBom(line).trim();
  if (!trimmed) return null;

  try {
    const data = JSON.parse(trimmed) as { cwd?: unknown };
    if (typeof data.cwd === "string") {
      return data.cwd;
    }
  } catch {
    // Skip invalid or partial JSONL lines.
  }

  return null;
}

/**
 * Read the working directory (cwd) from a session file.
 * This is the most reliable way to get the actual project path.
 *
 * The cwd is stored near the start of Claude JSONL files, but YA queue
 * bookkeeping can prepend long prompt lines before the first cwd-bearing entry.
 * Complete records are parsed within a bounded prefix. A record that runs past
 * the prefix, such as a first prompt with inline images, is finished by a
 * scan for its own cwd that never holds the record. One larger than the whole
 * prefix also leaves the records after it a prefix of their own.
 *
 * @param sessionFilePath - Absolute path to the session .jsonl file
 * @returns The cwd field value, or null if not found
 */
export async function readCwdFromSessionFile(
  sessionFilePath: string,
): Promise<string | null> {
  let fd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fd = await open(sessionFilePath, "r");
    let recordStart = 0;
    while (recordStart < CWD_SCAN_MAX_BYTES) {
      const prefix = await readCwdFromPrefix(fd, recordStart);
      if (prefix.cwd) return prefix.cwd;
      if (prefix.unfinishedRecord === null) return null;

      const record = await readJsonlRecordStringField(
        fd,
        prefix.unfinishedRecord,
        CWD_SCAN_MAX_BYTES,
        "cwd",
      );
      if (record.value) return record.value;
      if (
        record.nextRecord === null ||
        record.nextRecord - prefix.unfinishedRecord <= CWD_SCAN_PREFIX_BYTES
      ) {
        return null;
      }
      recordStart = record.nextRecord;
    }
    return null;
  } catch {
    return null;
  } finally {
    await fd?.close();
  }
}

/** Parse the complete records in one prefix, noting one left unfinished. */
async function readCwdFromPrefix(
  fd: FileHandle,
  start: number,
): Promise<{ cwd: string | null; unfinishedRecord: number | null }> {
  const decoder = new StringDecoder("utf8");
  const end = Math.min(start + CWD_SCAN_PREFIX_BYTES, CWD_SCAN_MAX_BYTES);
  const buf = Buffer.allocUnsafe(CWD_SCAN_CHUNK_BYTES);
  let offset = start;
  let recordStart = start;
  let pending = "";

  while (offset < end) {
    const { bytesRead } = await fd.read(
      buf,
      0,
      Math.min(CWD_SCAN_CHUNK_BYTES, end - offset),
      offset,
    );
    if (bytesRead === 0) {
      const cwd = extractCwdFromJsonLine(pending + decoder.end());
      return { cwd, unfinishedRecord: null };
    }
    const bytes = buf.subarray(0, bytesRead);
    const newline = bytes.lastIndexOf(0x0a);
    if (newline !== -1) recordStart = offset + newline + 1;
    offset += bytesRead;
    pending += decoder.write(bytes);

    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const cwd = extractCwdFromJsonLine(line);
      if (cwd) return { cwd, unfinishedRecord: null };
    }
  }
  return {
    cwd: null,
    unfinishedRecord: recordStart < end ? recordStart : null,
  };
}

/**
 * Determine the file type from a relative path within ~/.claude.
 *
 * @param relativePath - Path relative to ~/.claude (e.g., "projects/xxx/session.jsonl")
 */
export function getFileTypeFromRelativePath(
  relativePath: string,
):
  | "session"
  | "agent-session"
  | "settings"
  | "credentials"
  | "telemetry"
  | "other" {
  // Session files: projects/<encoded-path>/<session-id>.jsonl
  if (
    (relativePath.includes("projects/") ||
      relativePath.includes("projects\\")) &&
    relativePath.endsWith(".jsonl")
  ) {
    const filename = basename(relativePath);
    if (filename.startsWith("agent-")) {
      return "agent-session";
    }
    return "session";
  }

  // Settings file
  if (relativePath === "settings.json") {
    return "settings";
  }

  // Credentials
  if (
    relativePath === "credentials.json" ||
    relativePath.includes("credentials")
  ) {
    return "credentials";
  }

  // Telemetry (statsig, analytics)
  if (
    relativePath.startsWith("statsig/") ||
    relativePath.startsWith("statsig\\")
  ) {
    return "telemetry";
  }

  return "other";
}
