import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { AuthService } from "../auth/AuthService.js";
import type { LimitedUsersService } from "../auth/LimitedUsersService.js";
import { createAuthRoutes } from "../auth/routes.js";
import type { DesktopBootstrapService } from "../desktop/DesktopBootstrapService.js";
import type { NativePushService } from "../push/NativePushService.js";
import {
  createRemoteAccessRoutes,
  type RemoteAccessService,
  type RemoteSessionService,
} from "../remote-access/index.js";
import type { SyncRelayConnection } from "../server-relay-connection.js";
import type { RelayClientService } from "../services/RelayClientService.js";
import type { SecurityClientService } from "../services/SecurityClientService.js";
import { createNativePushRoutes } from "./native-push.js";
import { createSecurityClientRoutes } from "./security-clients.js";

/** The AppOptions values the account access routes read. */
interface AccountAccessMountOptions {
  authService?: AuthService;
  authDisabled?: boolean;
  desktopAuthToken?: string;
  desktopBootstrapService?: DesktopBootstrapService;
  limitedUsersService?: LimitedUsersService;
  remoteAccessService?: RemoteAccessService;
  remoteSessionService?: RemoteSessionService;
  relayClientService?: RelayClientService;
  relayConfigCallbackHolder?: { callback?: SyncRelayConnection };
  securityClientService?: SecurityClientService;
  nativePushService?: NativePushService;
}

/**
 * Mounts the routes a client signs in and registers itself through: server
 * logins, remote access, security clients and their native push.
 */
export function mountAccountAccessRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: AccountAccessMountOptions,
  {
    isLimitedUsersEnabled,
    serializeAccountMutation,
  }: {
    isLimitedUsersEnabled: () => boolean;
    serializeAccountMutation?: <T>(fn: () => Promise<T>) => Promise<T>;
  },
): void {
  // Auth routes (always mounted if authService is provided)
  // This allows checking auth status and enabling/disabling from settings
  if (options.authService) {
    app.route(
      "/api/auth",
      createAuthRoutes({
        authService: options.authService,
        authDisabled: options.authDisabled,
        desktopAuthToken: options.desktopAuthToken,
        desktopBootstrapService: options.desktopBootstrapService,
        limitedUsers: options.limitedUsersService,
        isLimitedUsersEnabled,
        getOwnerRelayUsername: () =>
          options.remoteAccessService?.getUsername() ?? null,
      }),
    );
  }

  // Remote access routes (SRP authentication, over a relay or directly)
  if (options.remoteAccessService) {
    const callbackHolder = options.relayConfigCallbackHolder;
    app.route(
      "/api/remote-access",
      createRemoteAccessRoutes({
        remoteAccessService: options.remoteAccessService,
        remoteSessionService: options.remoteSessionService,
        relayClientService: options.relayClientService,
        onRelayConfigChanged: callbackHolder
          ? (syncOptions) =>
              callbackHolder.callback?.(syncOptions) ?? Promise.resolve()
          : undefined,
        hasLimitedUser: (username) =>
          options.limitedUsersService?.hasUsername(username) ?? false,
        serializeAccountMutation,
      }),
    );
  }

  if (options.securityClientService) {
    app.route("/", createSecurityClientRoutes(options.securityClientService));
    if (options.nativePushService)
      app.route(
        "/",
        createNativePushRoutes(
          options.securityClientService,
          options.nativePushService,
        ),
      );
  }
}
