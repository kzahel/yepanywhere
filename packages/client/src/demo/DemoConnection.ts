import type {
  GitWorktreeCoverage,
  StagedAttachmentRef,
  UploadedFile,
} from "@yep-anywhere/shared";
import type { Connection } from "../lib/connection/types";
import {
  SourceTransportUnsupportedError,
  type SessionSubscriptionOptions,
  type SessionWatchSubscriptionOptions,
  type SourceTransport,
  type SourceTransportStatusSnapshot,
  type StreamHandlers,
  type Subscription,
} from "../lib/transport/types";
import { DemoHttpError } from "./demoHttpError";
import type { DemoWorkspace } from "./demoWorkspace";

const READY: SourceTransportStatusSnapshot = {
  kind: "secure",
  state: "ready",
  channels: [{ name: "secure-websocket", state: "connected" }],
};

/**
 * The demo's only transport: every request and subscription is answered by
 * the in-browser {@link DemoWorkspace}. It never opens a socket or issues a
 * network request, and it reports itself as an always-ready secure source so
 * the client takes the same paths it takes for a hosted relay connection.
 */
export class DemoConnection implements SourceTransport, Connection {
  readonly kind = "secure" as const;
  readonly mode = "secure" as const;
  // Nothing here can deliver Web Push, and the demo ships no service worker.
  readonly capabilities = { sameOriginUrls: false, browserPush: false };
  readonly status = {
    getSnapshot: () => READY,
    subscribe: () => () => {},
  };
  private readonly workspace: DemoWorkspace;

  constructor(workspace: DemoWorkspace) {
    this.workspace = workspace;
  }

  fetch<T>(path: string, init?: RequestInit): Promise<T> {
    return this.workspace.request(path, init) as Promise<T>;
  }

  async fetchResponse(path: string, init?: RequestInit): Promise<Response> {
    const stream = this.workspace.streamResponse(path, init);
    if (stream) return stream;
    try {
      const body = await this.workspace.request(path, init);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      const status = error instanceof DemoHttpError ? error.status : 500;
      return new Response(JSON.stringify({ error: (error as Error).message }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  fetchStream(path: string, init?: RequestInit): Promise<Response> {
    const stream = this.workspace.streamResponse(path, init);
    if (stream) return Promise.resolve(stream);
    return this.fetchResponse(path, init);
  }

  fetchBlob(path: string): Promise<Blob> {
    return this.workspace.blob(path);
  }

  upload(
    _projectId: string,
    _sessionId: string,
    _file: File,
  ): Promise<UploadedFile> {
    return Promise.reject(this.unsupported("upload"));
  }

  uploadStagedAttachment(_file: File): Promise<StagedAttachmentRef> {
    return Promise.reject(this.unsupported("upload"));
  }

  subscribeSession(
    sessionId: string,
    handlers: StreamHandlers,
    _lastEventId?: string,
    _options?: SessionSubscriptionOptions,
  ): Subscription {
    return this.workspace.subscribeSession(sessionId, handlers);
  }

  subscribeSessionWatch(
    _sessionId: string,
    handlers: StreamHandlers,
    _options?: SessionWatchSubscriptionOptions,
  ): Subscription {
    return this.workspace.subscribePassive(handlers);
  }

  subscribeActivity(handlers: StreamHandlers): Subscription {
    return this.workspace.subscribeActivity(handlers);
  }

  subscribeGlossary(_projectId: string, handlers: StreamHandlers) {
    return this.workspace.subscribePassive(handlers);
  }

  subscribeWorktree(
    _projectId: string,
    _coverage: GitWorktreeCoverage,
    handlers: StreamHandlers,
  ): Subscription {
    return this.workspace.subscribePassive(handlers);
  }

  async reconnect(): Promise<void> {}

  dispose(): void {}

  private unsupported(operation: string): Error {
    return new SourceTransportUnsupportedError({
      kind: this.kind,
      operation,
      message: "Uploads are not available in the demo",
    });
  }
}
