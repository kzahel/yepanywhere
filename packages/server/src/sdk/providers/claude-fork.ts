import { constants } from "node:fs";
import { open as openFile, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  type SessionStore,
  type SessionStoreEntry,
  forkSession as sdkForkSession,
} from "@anthropic-ai/claude-agent-sdk";
import { parseNativeSessionId } from "@yep-anywhere/shared";
import {
  captureClaudeCopyBoundary,
  type ClaudeCopyBoundary,
} from "../../sessions/claude-copy-boundary.js";
import { assertClaudeCopyRoot } from "../../sessions/fork.js";
import { resolveNativeSessionRef } from "../../sessions/SessionIdentityStore.js";
import type { ClaudeProviderHost } from "./claude-provider-host.js";
import {
  assertProviderForkSource,
  type ProviderForkOptions,
  type ProviderForkResult,
} from "./types.js";

const SESSION_ID_PATTERN = /^[0-9a-f-]{36}$/i;

function assertClaudeForkSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("Invalid Claude fork session id");
  }
}

function createClaudeForkStore(
  directory: FileHandle | string,
  copied?: (boundary: ClaudeCopyBoundary | undefined) => void,
): SessionStore {
  const directoryPath =
    typeof directory === "string" ? directory : `/proc/self/fd/${directory.fd}`;
  return {
    async load(key): Promise<SessionStoreEntry[] | null> {
      if (key.subpath) {
        throw new Error("Claude fork source subpaths are not supported");
      }
      assertClaudeForkSessionId(key.sessionId);
      let file: FileHandle;
      try {
        file = await openFile(
          join(directoryPath, `${key.sessionId}.jsonl`),
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return null;
        }
        throw error;
      }
      try {
        const content = await file.readFile("utf8");
        const entries: SessionStoreEntry[] = [];
        for (const line of content.split("\n")) {
          if (!line.trim()) continue;
          try {
            entries.push(JSON.parse(line) as SessionStoreEntry);
          } catch {
            /* Match the native SDK's malformed/torn-row tolerance. */
          }
        }
        return entries;
      } finally {
        await file.close();
      }
    },
    async append(key, entries): Promise<void> {
      if (key.subpath) {
        throw new Error("Claude fork target subpaths are not supported");
      }
      assertClaudeForkSessionId(key.sessionId);
      const file = await openFile(
        join(directoryPath, `${key.sessionId}.jsonl`),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(
          `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
          "utf8",
        );
        copied?.(captureClaudeCopyBoundary(entries));
      } finally {
        await file.close();
      }
    },
  };
}

/**
 * Fork a session's transcript into a new resumable session via the Agent
 * SDK (`forkSession`): copies the jsonl with remapped UUIDs, optionally
 * sliced at `upToMessageId`. The kept prefix is byte-identical to the
 * source, so provider prompt-cache warmth carries over on resume.
 */
export async function forkClaudeSession(
  host: ClaudeProviderHost,
  options: ProviderForkOptions,
): Promise<ProviderForkResult> {
  assertProviderForkSource(options, host.providerName());
  if (options.boundary && options.boundary.kind !== "message") {
    throw new Error("Claude fork requires a message boundary");
  }
  let copyBoundary: ClaudeCopyBoundary | undefined;
  const copied = (boundary: ClaudeCopyBoundary | undefined) => {
    copyBoundary = boundary;
  };
  const upToMessageId =
    options.boundary?.kind === "message"
      ? options.boundary.messageId
      : options.upToMessageId;
  if (!options.sessionSandbox) {
    if (options.nativeSource)
      await assertClaudeCopyRoot(
        options.nativeSource.native.storageScope,
        host.getEnv().CLAUDE_CONFIG_DIR,
      );
    const result = await sdkForkSession(options.nativeSessionId, {
      dir: options.cwd,
      upToMessageId,
      title: options.title,
      ...(options.nativeSource
        ? {
            sessionStore: createClaudeForkStore(
              options.nativeSource.native.storageScope,
              copied,
            ),
          }
        : {}),
    });
    const nativeChildId = parseNativeSessionId(result.sessionId);
    return options.nativeSource
      ? {
          nativeSessionId: nativeChildId,
          ...(copyBoundary ? { copyBoundary } : {}),
          filePath: join(
            options.nativeSource.native.storageScope,
            nativeChildId + ".jsonl",
          ),
          native: await resolveNativeSessionRef(
            host.providerName(),
            options.nativeSource.native.storageScope,
            nativeChildId,
          ),
          transcriptProjectId: options.nativeSource.projectId,
        }
      : { nativeSessionId: nativeChildId };
  }
  const directory = await options.sessionSandbox.openTranscriptDirectory();
  try {
    if (
      options.nativeSource &&
      (await realpath(options.sessionSandbox.transcriptDir)) !==
        options.nativeSource.native.storageScope
    ) {
      throw new Error(
        "Claude fork source does not match the inherited private transcript root",
      );
    }
    const result = await sdkForkSession(options.nativeSessionId, {
      dir: options.cwd,
      upToMessageId,
      title: options.title,
      sessionStore: createClaudeForkStore(directory, copied),
    });
    const nativeChildId = parseNativeSessionId(result.sessionId);
    return {
      nativeSessionId: nativeChildId,
      ...(copyBoundary ? { copyBoundary } : {}),
      filePath: join(
        options.sessionSandbox.transcriptDir,
        nativeChildId + ".jsonl",
      ),
      native: await resolveNativeSessionRef(
        host.providerName(),
        options.sessionSandbox.transcriptDir,
        nativeChildId,
      ),
      ...(options.nativeSource
        ? { transcriptProjectId: options.nativeSource.projectId }
        : {}),
    };
  } finally {
    await directory.close();
  }
}
