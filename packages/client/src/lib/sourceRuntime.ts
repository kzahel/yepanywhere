import { createSessionApi } from "../api/sessionClient";
import {
  clearClientSummarySource,
  getClientSummarySnapshotForSource,
  getClientSummaryStoreForSource,
  getCurrentClientSummarySourceKey,
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY,
  reportGlobalSessionsCollectionSnapshot,
  reportInboxCollectionSnapshot,
  reportProjectCollectionSnapshot,
  reportProjectQueueCollectionSnapshot,
  reportProjectQueueGlobalCollectionSnapshot,
  reportProjectsCollectionSnapshot,
  reportProviderRuntimeStatusSnapshot,
  reportSessionCollectionCreated,
  reportSessionCollectionMetadataChanged,
  retainClientSummaryActivitySubscription,
  retainClientSummaryDraftDecorations,
  setCurrentClientSummarySourceKey,
  type ClientSummarySourceKey,
} from "./clientSummaryStore";
import { defaultSessionDetailMemoryCache } from "./sessionDetail/sessionDetailStore";
import {
  LocalhostSourceTransport,
  type LocalhostSourceTransportOptions,
  SecureSourceTransport,
  type SecureSourceTransportOptions,
  type SourceTransport,
  WebSocketSourceTransport,
  type WebSocketSourceTransportOptions,
} from "./transport";
import type {
  YaSourceRuntime,
  SourceApiClient,
  SessionDetailRuntime,
  SourceSummaryRuntime,
} from "./sourceRuntimeTypes";

export type SourceTransportRegistration =
  | {
      kind: "localhost";
      options?: LocalhostSourceTransportOptions;
    }
  | {
      kind: "websocket";
      options?: WebSocketSourceTransportOptions;
    }
  | {
      kind: "secure";
      options?: SecureSourceTransportOptions;
    }
  | {
      kind: "custom";
      createTransport: () => SourceTransport;
    };

export interface SourceRuntimeRegistry {
  registerSourceTransport(
    sourceKey: ClientSummarySourceKey,
    registration: SourceTransportRegistration,
  ): SourceTransport;
  getOrCreateSourceTransport(
    sourceKey: ClientSummarySourceKey,
  ): SourceTransport;
  getOrCreateSourceRuntime(sourceKey: ClientSummarySourceKey): YaSourceRuntime;
  getCurrentSourceRuntime(): YaSourceRuntime;
  setCurrentSourceKey(sourceKey: ClientSummarySourceKey): void;
  disposeSource(sourceKey: ClientSummarySourceKey): void;
}

export interface SourceRuntimeRegistryOptions {
  apiClient?: SourceApiClient;
  sessionDetails?: SessionDetailRuntime;
  defaultTransportRegistration?: SourceTransportRegistration;
  createSummaryRuntime?: (
    sourceKey: ClientSummarySourceKey,
    getTransport: () => SourceTransport,
  ) => SourceSummaryRuntime;
  getCurrentSourceKey?: () => ClientSummarySourceKey;
  setCurrentSourceKey?: (sourceKey: ClientSummarySourceKey) => void;
}

const LOCALHOST_TRANSPORT_REGISTRATION: SourceTransportRegistration = {
  kind: "localhost",
};
const SECURE_TRANSPORT_REGISTRATION: SourceTransportRegistration = {
  kind: "secure",
};

function createTransport(
  registration: SourceTransportRegistration,
): SourceTransport {
  switch (registration.kind) {
    case "localhost":
      return new LocalhostSourceTransport(registration.options);
    case "websocket":
      return new WebSocketSourceTransport(registration.options);
    case "secure":
      return new SecureSourceTransport(registration.options);
    case "custom":
      return registration.createTransport();
  }
}

function sameTransportRegistration(
  left: SourceTransportRegistration,
  right: SourceTransportRegistration,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "custom" && right.kind === "custom") {
    return left.createTransport === right.createTransport;
  }
  return true;
}

function sessionApiOn(transport: SourceTransport) {
  return createSessionApi((path, options) => transport.fetch(path, options));
}

/** Sends each request on whichever source is selected when it starts. */
const currentSessionApi = createSessionApi((path, options) =>
  getSourceRuntimeRegistry()
    .getCurrentSourceRuntime()
    .transport.fetch(path, options),
);

const currentSourceApiClient: SourceApiClient = {
  getSession: (input) => {
    const { projectId, sessionId } = input;
    const sessionApi = input.transport
      ? sessionApiOn(input.transport)
      : currentSessionApi;
    if (input.fullHistory === true) {
      if (!input.fullHistoryReason.trim()) {
        throw new Error("Full-history session request requires a reason.");
      }
      return sessionApi.getSession(projectId, sessionId, undefined, {
        fullHistory: true,
        fullHistoryReason: input.fullHistoryReason,
        ...(input.tailTurns !== undefined
          ? { tailTurns: input.tailTurns }
          : {}),
        ...(input.tailFrom ? { tailFrom: input.tailFrom } : {}),
        ...(input.view ? { view: input.view } : {}),
      });
    }

    const { afterMessageId, tailCompactions, beforeMessageId, tailTurns } =
      input;
    const { tailFrom } = input;
    let options:
      | {
          tailCompactions?: number;
          beforeMessageId?: string;
          tailTurns?: number;
          tailFrom?: string;
          fullHistory?: boolean;
          fullHistoryReason?: string;
          view?: "conversation";
        }
      | undefined;
    const hasAfterMessageId = Boolean(afterMessageId);
    const hasBounds =
      hasAfterMessageId ||
      tailCompactions !== undefined ||
      beforeMessageId !== undefined ||
      tailTurns !== undefined ||
      tailFrom !== undefined;
    if (!hasBounds) {
      throw new Error(
        "Session detail request requires bounds or explicit fullHistory.",
      );
    }
    if (
      tailCompactions !== undefined ||
      beforeMessageId !== undefined ||
      tailTurns !== undefined ||
      tailFrom !== undefined
    ) {
      options = {
        tailCompactions,
        beforeMessageId,
        tailTurns,
        tailFrom,
        ...(input.view ? { view: input.view } : {}),
      };
    }
    if (!options) {
      return sessionApi.getSession(projectId, sessionId, afterMessageId);
    }
    return sessionApi.getSession(projectId, sessionId, afterMessageId, options);
  },
  getSessionMetadata: ({ projectId, sessionId, transport }) =>
    (transport
      ? sessionApiOn(transport)
      : currentSessionApi
    ).getSessionMetadata(projectId, sessionId),
  hydrateSessionMessages: ({
    projectId,
    sessionId,
    messageIds,
    transport,
    signal,
  }) =>
    sessionApiOn(transport).hydrateSessionMessages(
      projectId,
      sessionId,
      messageIds,
      signal,
    ),
};

const currentSessionDetailRuntime: SessionDetailRuntime = {
  cache: defaultSessionDetailMemoryCache,
};

function createCurrentSourceSummaryRuntime(
  sourceKey: ClientSummarySourceKey,
  getTransport: () => SourceTransport,
): SourceSummaryRuntime {
  return {
    sourceKey,
    getStore: () => getClientSummaryStoreForSource(sourceKey),
    getSnapshot: () => getClientSummarySnapshotForSource(sourceKey),
    clear: () => clearClientSummarySource(sourceKey),
    retainActivitySubscription: () =>
      retainClientSummaryActivitySubscription(sourceKey, getTransport()),
    retainDraftDecorations: () =>
      retainClientSummaryDraftDecorations(sourceKey),
    reportGlobalSessionsCollectionSnapshot: (input, requestStartedAt) => {
      reportGlobalSessionsCollectionSnapshot(
        sourceKey,
        input,
        requestStartedAt,
      );
    },
    reportInboxCollectionSnapshot: (input, requestStartedAt, view) => {
      reportInboxCollectionSnapshot(sourceKey, input, requestStartedAt, view);
    },
    reportProjectsCollectionSnapshot: (input, requestStartedAt) => {
      reportProjectsCollectionSnapshot(sourceKey, input, requestStartedAt);
    },
    reportProjectCollectionSnapshot: (input, requestStartedAt) => {
      reportProjectCollectionSnapshot(sourceKey, input, requestStartedAt);
    },
    reportProjectQueueCollectionSnapshot: (input, requestStartedAt) => {
      reportProjectQueueCollectionSnapshot(sourceKey, input, requestStartedAt);
    },
    reportProjectQueueGlobalCollectionSnapshot: (input, requestStartedAt) => {
      reportProjectQueueGlobalCollectionSnapshot(
        sourceKey,
        input,
        requestStartedAt,
      );
    },
    reportProviderRuntimeStatusSnapshot: (input, observedAt) => {
      reportProviderRuntimeStatusSnapshot(sourceKey, input, observedAt);
    },
    reportSessionCollectionCreated: (event, observedAt) => {
      reportSessionCollectionCreated(sourceKey, event, observedAt);
    },
    reportSessionCollectionMetadataChanged: (event, observedAt) => {
      reportSessionCollectionMetadataChanged(sourceKey, event, observedAt);
    },
  };
}

class DefaultSourceRuntimeRegistry implements SourceRuntimeRegistry {
  private readonly runtimes = new Map<
    ClientSummarySourceKey,
    YaSourceRuntime
  >();
  private readonly transports = new Map<
    ClientSummarySourceKey,
    SourceTransport
  >();
  private readonly transportRegistrations = new Map<
    ClientSummarySourceKey,
    SourceTransportRegistration
  >();
  private readonly apiClient: SourceApiClient;
  private readonly sessionDetails: SessionDetailRuntime;
  private readonly defaultTransportRegistration: SourceTransportRegistration;
  private readonly createSummaryRuntime: (
    sourceKey: ClientSummarySourceKey,
    getTransport: () => SourceTransport,
  ) => SourceSummaryRuntime;
  private readonly readCurrentSourceKey: () => ClientSummarySourceKey;
  private readonly writeCurrentSourceKey: (
    sourceKey: ClientSummarySourceKey,
  ) => void;

  constructor(options: SourceRuntimeRegistryOptions = {}) {
    this.apiClient = options.apiClient ?? currentSourceApiClient;
    this.sessionDetails = options.sessionDetails ?? currentSessionDetailRuntime;
    this.defaultTransportRegistration =
      options.defaultTransportRegistration ?? LOCALHOST_TRANSPORT_REGISTRATION;
    this.createSummaryRuntime =
      options.createSummaryRuntime ?? createCurrentSourceSummaryRuntime;
    this.readCurrentSourceKey =
      options.getCurrentSourceKey ?? getCurrentClientSummarySourceKey;
    this.writeCurrentSourceKey =
      options.setCurrentSourceKey ?? setCurrentClientSummarySourceKey;
  }

  registerSourceTransport(
    sourceKey: ClientSummarySourceKey,
    registration: SourceTransportRegistration,
  ): SourceTransport {
    const previousRegistration = this.resolveTransportRegistration(sourceKey);
    this.transportRegistrations.set(sourceKey, registration);

    const existingTransport = this.transports.get(sourceKey);
    if (!existingTransport) {
      return this.createAndStoreTransport(sourceKey, registration);
    }
    if (sameTransportRegistration(previousRegistration, registration)) {
      return existingTransport;
    }

    existingTransport.dispose();
    const transport = this.createAndStoreTransport(sourceKey, registration);
    const runtime = this.runtimes.get(sourceKey);
    if (runtime) {
      runtime.transport = transport;
    }
    return transport;
  }

  getOrCreateSourceTransport(
    sourceKey: ClientSummarySourceKey,
  ): SourceTransport {
    const existingTransport = this.transports.get(sourceKey);
    if (existingTransport) return existingTransport;
    return this.createAndStoreTransport(
      sourceKey,
      this.resolveTransportRegistration(sourceKey),
    );
  }

  getOrCreateSourceRuntime(sourceKey: ClientSummarySourceKey): YaSourceRuntime {
    let runtime = this.runtimes.get(sourceKey);
    if (!runtime) {
      const transport = this.getOrCreateSourceTransport(sourceKey);
      const base: Omit<YaSourceRuntime, "summary"> = {
        sourceKey,
        transport,
        api: this.apiClient,
        sessionDetails: this.sessionDetails,
      };
      // Extends `base` in place: registering a new transport replaces it on
      // this same object, which is where the summary runtime reads it.
      runtime = Object.assign(base, {
        summary: this.createSummaryRuntime(sourceKey, () => base.transport),
      });
      this.runtimes.set(sourceKey, runtime);
    }
    return runtime;
  }

  getCurrentSourceRuntime(): YaSourceRuntime {
    return this.getOrCreateSourceRuntime(this.readCurrentSourceKey());
  }

  setCurrentSourceKey(sourceKey: ClientSummarySourceKey): void {
    this.writeCurrentSourceKey(sourceKey);
  }

  disposeSource(sourceKey: ClientSummarySourceKey): void {
    this.runtimes.delete(sourceKey);
    this.transports.get(sourceKey)?.dispose();
    this.transports.delete(sourceKey);
    this.transportRegistrations.delete(sourceKey);
  }

  resetForTests(): void {
    for (const transport of this.transports.values()) {
      transport.dispose();
    }
    this.runtimes.clear();
    this.transports.clear();
    this.transportRegistrations.clear();
  }

  private resolveTransportRegistration(
    sourceKey: ClientSummarySourceKey,
  ): SourceTransportRegistration {
    const registration = this.transportRegistrations.get(sourceKey);
    if (registration) return registration;
    if (sourceKey === LOCAL_CLIENT_SUMMARY_SOURCE_KEY) {
      return LOCALHOST_TRANSPORT_REGISTRATION;
    }
    if (sourceKey === REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY) {
      return SECURE_TRANSPORT_REGISTRATION;
    }
    return this.defaultTransportRegistration;
  }

  private createAndStoreTransport(
    sourceKey: ClientSummarySourceKey,
    registration: SourceTransportRegistration,
  ): SourceTransport {
    const transport = createTransport(registration);
    this.transports.set(sourceKey, transport);
    return transport;
  }
}

export function createSourceRuntimeRegistry(
  options: SourceRuntimeRegistryOptions = {},
): SourceRuntimeRegistry {
  return new DefaultSourceRuntimeRegistry(options);
}

const defaultSourceRuntimeRegistry = new DefaultSourceRuntimeRegistry();

export function getSourceRuntimeRegistry(): SourceRuntimeRegistry {
  return defaultSourceRuntimeRegistry;
}

export function resetSourceRuntimeRegistryForTests(): void {
  defaultSourceRuntimeRegistry.resetForTests();
}

export function getOrCreateCurrentSourceRuntime(
  sourceKey: ClientSummarySourceKey,
): YaSourceRuntime {
  return defaultSourceRuntimeRegistry.getOrCreateSourceRuntime(sourceKey);
}
