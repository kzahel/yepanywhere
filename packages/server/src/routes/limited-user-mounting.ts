import type { HttpBindings } from "@hono/node-server";
import type { LimitedUserGrants } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import { getCookie as getRequestCookie } from "hono/cookie";
import type { AuthService } from "../auth/AuthService.js";
import type { LimitedUsersService } from "../auth/LimitedUsersService.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import { SESSION_COOKIE_NAME } from "../auth/routes.js";
import type { SessionAccessResolver } from "../auth/sessionAccess.js";
import type { DraftStore } from "../drafts/DraftStore.js";
import {
  createLimitedUsersMiddleware,
  operatorPrincipal,
} from "../middleware/limited-users.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import type {
  RemoteAccessService,
  RemoteSessionService,
} from "../remote-access/index.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { createUsersRoutes } from "./users.js";

/** The AppOptions values limited-user mounting reads. */
interface LimitedUserMountOptions {
  authService?: AuthService;
  limitedUsersService?: LimitedUsersService;
  remoteAccessService?: RemoteAccessService;
  remoteSessionService?: RemoteSessionService;
  serverSettingsService?: ServerSettingsService;
  userUsageService?: UserUsageService;
}

interface LimitedUserMountDeps {
  projectAppStore: ProjectAppStore;
  draftStore: DraftStore | undefined;
  isLimitedUsersEnabled: () => boolean;
  getActiveLimitedGrants: (username: string) => LimitedUserGrants | null;
  sessionAccessResolver: SessionAccessResolver;
  serializeAccountMutation?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/**
 * Mounts the middleware that resolves who is acting, and the routes that
 * manage limited users. A server without them, or without logins, answers as
 * its operator. Every route that reads the principal is mounted after this.
 */
export function mountLimitedUsers(
  app: Hono<{ Bindings: HttpBindings }>,
  options: LimitedUserMountOptions,
  {
    projectAppStore,
    draftStore,
    isLimitedUsersEnabled,
    getActiveLimitedGrants,
    sessionAccessResolver,
    serializeAccountMutation,
  }: LimitedUserMountDeps,
): void {
  const limitedUsersService = options.limitedUsersService;
  if (limitedUsersService && options.authService) {
    const authService = options.authService;
    const v0Principal = createLimitedUsersMiddleware({
      getActiveGrants: getActiveLimitedGrants,
      getHiddenProjectIds: (username) =>
        projectAppStore.hiddenProjectIds(username),
      sessionAccess: sessionAccessResolver,
      isCurrentOwnerLogin: (login) =>
        options.remoteAccessService?.isCurrentOwnerLogin(login) ?? false,
      getCookieSessionUsername: async (c) =>
        authService.getSessionUsername(
          getRequestCookie(c, SESSION_COOKIE_NAME),
        ),
      getCookieSecret: () => authService.getCookieSecret(),
    });
    app.use("/v0/*", v0Principal);
    app.use("/api/*", v0Principal);
    app.route(
      "/api/users",
      createUsersRoutes({
        forgetDrafts: (username) => draftStore?.deleteOwner(username),
        limitedUsers: limitedUsersService,
        authService,
        getOwnerUsername: () =>
          options.remoteAccessService?.getUsername() ?? null,
        serializeAccountMutation,
        isEnabled: isLimitedUsersEnabled,
        setEnabled: async (enabled) => {
          await options.serverSettingsService?.updateSettings({
            limitedUsersEnabled: enabled,
          });
          if (enabled) {
            await options.remoteSessionService?.purgeLegacySessions();
          }
        },
        ...(options.userUsageService
          ? { userUsage: options.userUsageService }
          : {}),
        revokeUserLogins: async (username) => {
          await authService.invalidateUserSessions(username);
          // Even when an older install holds a limited user under the owner's
          // Remote Access name, revoke both explicitly limited and legacy
          // principal-less SRP sessions without ending explicit owner sessions.
          const isOwnerName =
            username === options.remoteAccessService?.getUsername();
          await options.remoteSessionService?.invalidateUserSessions(
            username,
            isOwnerName ? { nonOwnerOnly: true } : undefined,
          );
        },
        revokeRelaySession: async (sessionId) => {
          await options.remoteSessionService?.deleteSession(sessionId);
        },
      }),
    );
  }

  if (!limitedUsersService || !options.authService) {
    app.use("/v0/*", operatorPrincipal);
    app.use("/api/peers/*", operatorPrincipal);
    app.use("/api/media", operatorPrincipal);
    app.use("/api/media/*", operatorPrincipal);
  }
}
