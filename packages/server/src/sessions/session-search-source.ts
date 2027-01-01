import { join } from "node:path";
import {
  nativeSessionFamily,
  parseNativeSessionId,
} from "@yep-anywhere/shared";
import type { ConversationSourceDependencies } from "../conversation/conversation-source.js";
import { createSessionTextOpen } from "../conversation/provider-conversation-source.js";
import type { SessionSearchSource } from "../core-api/session-search.js";
import { CLAUDE_PROJECTS_DIR } from "../projects/paths.js";
import { antigravitySessionsDir } from "../sdk/providers/antigravity-runtime.js";
import type { SessionIdentityStore } from "./SessionIdentityStore.js";
import type { SessionReaderFactory } from "./types.js";
import {
  listTranscriptFiles,
  searchTranscriptFile,
  type TranscriptRoot,
} from "./transcript-file-search.js";

/** This server's transcripts, for the v0 session search. */
export function createSessionSearchSource(deps: {
  resolve: ConversationSourceDependencies["resolve"];
  readerFactory: SessionReaderFactory;
  identities?: Pick<SessionIdentityStore, "lookupViewerNative">;
  dataDir: string;
  projectsDir?: string;
  codexSessionsDir: string;
  grokSessionsDir: string;
  piSessionsDir: string;
  antigravitySessionsDir?: string;
}): SessionSearchSource {
  // Asked for each time: where `agy` keeps its store depends on its install.
  const roots = (): TranscriptRoot[] => [
    { family: "claude", path: deps.projectsDir ?? CLAUDE_PROJECTS_DIR },
    { family: "codex", path: deps.codexSessionsDir },
    { family: "grok", path: deps.grokSessionsDir },
    { family: "pi", path: deps.piSessionsDir },
    ...[
      deps.antigravitySessionsDir ?? antigravitySessionsDir(),
      // Sessions routed through Agent Auth Router have a profile of their own.
      join(
        deps.dataDir,
        "agent-auth-router/antigravity-home/antigravity-cli/conversations",
      ),
    ].map((store) => ({
      family: "antigravity" as const,
      path: join(store, "..", "brain"),
    })),
  ];
  return {
    open: createSessionTextOpen(deps),
    files: (family, since, signal) =>
      listTranscriptFiles(
        roots().filter((root) => !family || root.family === family),
        since,
        signal,
      ),
    searchFile: searchTranscriptFile,
    sessionIdOf(file) {
      const known = deps.identities?.lookupViewerNative(
        nativeSessionFamily(file.family),
        parseNativeSessionId(file.nativeId),
      );
      return known?.length === 1 ? String(known[0]!.sessionId) : undefined;
    },
  };
}
