import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import { VocabularyKeyterms } from "../services/voice/VocabularyKeyterms.js";
import { VocabularyLearning } from "../services/voice/VocabularyLearning.js";
import { VocabularyStore } from "../services/voice/VocabularyStore.js";
import type { SpeechBackendRegistry } from "../services/voice/registry.js";
import { vocabularySessions } from "../services/voice/vocabulary-sessions.js";
import type { ProviderResolutionDeps } from "../sessions/provider-resolution.js";
import type { EventBus } from "../watcher/index.js";
import { createSpeechVocabularyRoutes } from "./speech-vocabulary.js";

/** The AppOptions services vocabulary learning reads. */
interface SpeechVocabularyOptions {
  eventBus?: EventBus;
  speechBackendRegistry?: SpeechBackendRegistry;
}

/** createApp locals vocabulary learning closes over. */
interface SpeechVocabularyDeps {
  retainedCollections: RetainedSessionCollections;
  scanner: ProjectScanner;
  effectiveDataDir: string;
  sessionProviderResolutionDeps: () => ProviderResolutionDeps;
}

/**
 * Builds vocabulary learning and keyterm biasing, mounts their routes and
 * starts the first scan.
 */
export function mountSpeechVocabulary(
  app: Hono<{ Bindings: HttpBindings }>,
  options: SpeechVocabularyOptions,
  {
    retainedCollections,
    scanner,
    effectiveDataDir,
    sessionProviderResolutionDeps,
  }: SpeechVocabularyDeps,
) {
  // The learned vocabulary keeps its own SQLite file beside discovery's. The
  // server only starts once discovery has opened, which establishes the facts
  // it needs: a SQLite driver and a data directory on local disk
  // (topics/pluggable-speech-recognition.md § Keyterm Biasing).
  const catalog = retainedCollections;
  const store = new VocabularyStore(effectiveDataDir);
  const keyterms = new VocabularyKeyterms(store, effectiveDataDir);
  const learning = new VocabularyLearning(
    store,
    (cutoff, scan) =>
      vocabularySessions(
        catalog,
        scanner,
        sessionProviderResolutionDeps(),
        cutoff,
        scan,
      ),
    { reference: () => keyterms.reference() },
  );
  // Parsing the English baseline costs about 60 ms and the result is now kept
  // for the process lifetime, so pay it here rather than on whichever
  // dictation or scan asks first. Only for an owner who turned the feature
  // on; a server that never uses it should not read the list at all.
  if (store.settings().enabled || store.settings().biasing)
    void keyterms.reference().catch(() => {
      // Already logged and retried on demand by the keyterm path.
    });
  options.speechBackendRegistry?.setVocabularySource((context) =>
    keyterms.get(context?.sessionTerms, context?.sessionId),
  );
  const unsubscribeVocabulary = options.eventBus?.subscribe((event) => {
    if (event.type === "session-catalog-updated" && !event.catalog.refreshing)
      learning.scan(false);
  });
  app.route("/api/speech", createSpeechVocabularyRoutes(learning));
  learning.scan(false);
  return {
    close: async (): Promise<void> => {
      unsubscribeVocabulary?.();
      options.speechBackendRegistry?.setVocabularySource(undefined);
      await keyterms.close();
      await learning.close();
    },
  };
}
