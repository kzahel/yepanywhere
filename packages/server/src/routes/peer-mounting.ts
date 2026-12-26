import type { HttpBindings } from "@hono/node-server";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AgentServerTokens } from "../auth/AgentServerTokens.js";
import type { AuthService } from "../auth/AuthService.js";
import { API_OWNER_VARIABLE } from "../core-api/contracts.js";
import { CoreApiError } from "../core-api/service.js";
import type { DesktopBootstrapService } from "../desktop/DesktopBootstrapService.js";
import { getAuthenticatedSrpTransport } from "../middleware/authenticated-transport.js";
import type { PeerAccessManager } from "../peer-api/manager.js";
import { createPeerOwnerBinding } from "../peer-api/owner-proof.js";
import { createPeerManagementRoutes } from "../peer-api/routes.js";
import type {
  RemoteAccessService,
  RemoteSessionService,
} from "../remote-access/index.js";
import type { Supervisor } from "../supervisor/Supervisor.js";

/** The AppOptions values peer access mounting reads. */
interface PeerMountOptions {
  authService?: AuthService;
  peerAccess?: PeerAccessManager;
  desktopAuthToken?: string;
  desktopBootstrapService?: DesktopBootstrapService;
  remoteAccessService?: RemoteAccessService;
  remoteSessionService?: RemoteSessionService;
}

/** createApp locals the peer routes read. */
interface PeerMountDeps {
  publicServerId: string;
  supervisor: Supervisor;
  agentServerTokens: AgentServerTokens;
}

/**
 * Marks proven owners on `/v0`, mounts peer management and starts the peer
 * runtime. The owner middleware covers only routes registered after it, so
 * this must run before the `/v0` routes are mounted.
 */
export function mountPeerRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: PeerMountOptions,
  { publicServerId, supervisor, agentServerTokens }: PeerMountDeps,
) {
  if (options.peerAccess) {
    if (options.peerAccess.serverId !== publicServerId)
      throw new Error("Peer runtime profile identity mismatch");
    options.peerAccess.setRetirementHandler((grantId) =>
      supervisor.revokePeerAgentApiAccess(publicServerId, grantId),
    );
    const ownerBinding = options.authService
      ? createPeerOwnerBinding({
          authService: options.authService,
          desktopAuthToken: options.desktopAuthToken,
          desktopBootstrapService: options.desktopBootstrapService,
          remoteAccessService: options.remoteAccessService,
          agentServerTokens,
        })
      : () => null;
    const ownerProof = async (c: Context) => Boolean(await ownerBinding(c));
    const peerOwner: MiddlewareHandler = async (c, next) => {
      // A failed optional owner lookup cannot break existing local API access.
      if (await ownerProof(c).catch(() => false))
        c.set(API_OWNER_VARIABLE, true);
      await next();
    };
    app.use("/v0/*", peerOwner);
    app.route(
      "/api/peers",
      createPeerManagementRoutes(
        options.peerAccess,
        ownerProof,
        ownerBinding,
        async (c) => {
          const context = getAuthenticatedSrpTransport(c.env);
          if (
            !context ||
            !options.remoteSessionService ||
            !context.isActive?.()
          )
            throw new CoreApiError(
              "forbidden",
              "Cleanup requires this authenticated owner SRP session",
              403,
            );
          await options.remoteSessionService.deleteSession(context.sessionId);
          context.closeAfterResponse();
        },
      ),
    );
    options.peerAccess.startRoutes();
    return ownerBinding;
  }
  return undefined;
}
