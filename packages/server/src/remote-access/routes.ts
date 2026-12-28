/**
 * Remote access API routes.
 */

import { normalizeRelayUrl } from "@yep-anywhere/shared";
import { type Context, Hono } from "hono";
import { getAuthenticatedSrpTransport } from "../middleware/authenticated-transport.js";
import {
  type RemoteAccessChange,
  refuseUnconfirmedImpact,
  remoteAccessChangeImpact,
} from "../network/connection-impact.js";
import { recordAuthEvent } from "../security/authAuditLog.js";
import type { SyncRelayConnection } from "../server-relay-connection.js";
import type { RelayClientService } from "../services/RelayClientService.js";
import {
  type RemoteAccessService,
  remoteAccessUsernameError,
} from "./RemoteAccessService.js";
import type { RemoteSessionService } from "./RemoteSessionService.js";

export interface RemoteAccessRoutesOptions {
  remoteAccessService: RemoteAccessService;
  /** Optional session service for invalidating sessions on password change */
  remoteSessionService?: RemoteSessionService;
  /** Optional relay client service for status reporting */
  relayClientService?: RelayClientService;
  /** Reconcile the relay connection with the saved configuration. */
  onRelayConfigChanged?: SyncRelayConnection;
  /** Whether a limited user has this name, in any case. */
  hasLimitedUser?: (username: string) => boolean;
  /** Shared serializer with limited-user creation so username reservation is atomic. */
  serializeAccountMutation?: <T>(fn: () => Promise<T>) => Promise<T>;
}

type JsonBody = Record<string, unknown>;

async function readJsonObject(c: Context): Promise<JsonBody> {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error("A JSON object is required");
  return body as JsonBody;
}

function optionalField(
  body: JsonBody,
  name: string,
  type: "string",
): string | undefined;
function optionalField(
  body: JsonBody,
  name: string,
  type: "boolean",
): boolean | undefined;
function optionalField(
  body: JsonBody,
  name: string,
  type: "string" | "boolean",
): unknown {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value !== type) throw new Error(`${name} must be a ${type}`);
  return value;
}

export function createRemoteAccessRoutes(
  options: RemoteAccessRoutesOptions,
): Hono {
  const {
    remoteAccessService,
    remoteSessionService,
    relayClientService,
    onRelayConfigChanged,
    hasLimitedUser,
    serializeAccountMutation,
  } = options;
  const app = new Hono();

  /** Refuse a change that would cut off its own Remote Access caller. */
  const refuseSelfDisconnect = (c: Context, change: RemoteAccessChange) =>
    refuseUnconfirmedImpact(c, remoteAccessChangeImpact(c, change));

  /**
   * Bring the relay connection in line with a saved change. A caller on a
   * relay that is going away keeps its socket until its response is sent.
   */
  const applyRelayChange = async (
    c: Context,
    syncOptions?: { stopOnly?: boolean },
  ) => {
    const srp = getAuthenticatedSrpTransport(c.env);
    if (
      srp?.transport === "relay" &&
      (syncOptions?.stopOnly || !remoteAccessService.getRelayConfig())
    )
      srp.closeAfterResponse("Relay disabled");
    await onRelayConfigChanged?.(syncOptions);
  };

  /**
   * End every saved login of these usernames. One that cannot be saved does
   * not keep the others from ending.
   */
  const endLogins = async (usernames: (string | null)[]) => {
    const results = await Promise.allSettled(
      [...new Set(usernames)].map(async (username) => {
        if (!username) return;
        const count =
          (await remoteSessionService?.invalidateUserSessions(username)) ?? 0;
        if (count > 0) {
          console.log(
            `[RemoteAccess] Invalidated ${count} sessions for ${username}`,
          );
        }
      }),
    );
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  };

  /**
   * Carry out a saved change of the owner's password or username: end the
   * logins it voids, open and saved, then bring the relay in line. The caller
   * keeps its own socket until its response is sent. Saved logins end before a
   * relay can carry a new connection, but failing to end them never keeps a
   * relay running that the saved configuration no longer has.
   */
  const applyAccountChange = async (
    c: Context,
    hadActiveRelay: boolean,
    ...usernames: (string | null)[]
  ) => {
    const srp = getAuthenticatedSrpTransport(c.env);
    if (
      srp?.principal.kind === "owner" &&
      !remoteAccessService.isCurrentOwnerLogin(srp)
    )
      srp.closeAfterResponse("Credentials changed");
    remoteAccessService.closeStaleOwnerSockets();
    try {
      await endLogins(usernames);
    } catch (error) {
      if (hadActiveRelay || !remoteAccessService.getActiveRelayConfig())
        await applyRelayChange(c, { stopOnly: true });
      throw error;
    }
    await applyRelayChange(c);
  };

  /**
   * Check a username the owner asks for. A login names one account, so the
   * owner cannot take a limited user's name; user creation refuses the reverse.
   * The name the owner already has is no change: an older configuration may
   * have a limited user of that name, who still logs in only as themselves.
   */
  const requireOwnerUsername = (username: string) => {
    const error = remoteAccessUsernameError(username);
    if (error) throw new Error(error);
    if (
      username !== remoteAccessService.getUsername() &&
      hasLimitedUser?.(username)
    )
      throw new Error("Username is already used by a limited user");
  };

  /** Whether these settings drop or replace the relay in use; null is none. */
  const dropsRelay = (url: string | null, username: string | undefined) => {
    const relay = remoteAccessService.getRelayConfig();
    return (
      relay !== null &&
      (url !== normalizeRelayUrl(relay.url) || username !== relay.username)
    );
  };

  // Changes run one at a time: each judges the current configuration, its
  // caller included, before saving. The body is read first so a slow upload
  // holds up nobody else.
  let changes: Promise<unknown> = Promise.resolve();
  const serialize =
    serializeAccountMutation ??
    (<T>(fn: () => Promise<T>): Promise<T> => {
      const run = changes.then(fn, fn);
      changes = run.catch(() => {});
      return run;
    });
  app.use("*", async (c, next) => {
    if (c.req.method === "GET") return next();
    await c.req.text().catch(() => "");
    await serialize(async () => {
      await next();
    });
  });

  /**
   * GET /api/remote-access/config
   * Get current remote access configuration.
   */
  app.get("/config", async (c) => {
    const config = remoteAccessService.getConfig();
    return c.json(config);
  });

  /**
   * POST /api/remote-access/configure
   * Set the password, with optionally the username and relay mode, and enable
   * Remote Access.
   * Body: { password: string, username?: string, relayEnabled?: boolean,
   *         relayUrl?: string }
   * Omitted fields keep their current value; `{ password }` alone therefore
   * needs a username saved earlier, by PUT /relay for older clients.
   */
  app.post("/configure", async (c) => {
    try {
      const body = await readJsonObject(c);
      const password = optionalField(body, "password", "string");
      const relayEnabled = optionalField(body, "relayEnabled", "boolean");
      const relayUrl = optionalField(body, "relayUrl", "string");
      if (!password) throw new Error("Password is required");
      if (relayUrl !== undefined && relayEnabled !== true)
        throw new Error("relayUrl requires relayEnabled: true");

      const existingUsername = remoteAccessService.getUsername();
      const username =
        optionalField(body, "username", "string") ??
        existingUsername ??
        undefined;
      if (username !== undefined) requireOwnerUsername(username);
      const nextRelayUrl =
        (relayEnabled ?? remoteAccessService.isRelayEnabled())
          ? normalizeRelayUrl(
              relayUrl ?? remoteAccessService.getSavedRelayUrl() ?? "",
            )
          : null;

      const refusal = refuseSelfDisconnect(c, {
        endsLoginsOf: existingUsername,
        dropsRelay: dropsRelay(nextRelayUrl, username),
      });
      if (refusal) return refusal;

      const hadActiveRelay =
        remoteAccessService.getActiveRelayConfig() !== null;
      await remoteAccessService.configure(password, {
        username,
        relayEnabled,
        relayUrl,
      });
      const newUsername = remoteAccessService.getUsername();
      // The new name too, for logins left by an earlier holder of it.
      await applyAccountChange(
        c,
        hadActiveRelay,
        existingUsername,
        newUsername,
      );

      await recordAuthEvent(c, {
        event: "remote-access-configure",
        outcome: "success",
        account: newUsername ?? undefined,
        details: {
          mode: remoteAccessService.isRelayEnabled() ? "relay" : "direct-only",
        },
      });
      return c.json({ success: true, username: newUsername });
    } catch (error) {
      await recordAuthEvent(c, {
        event: "remote-access-configure",
        outcome: "failure",
        reason: "rejected",
      });
      const message =
        error instanceof Error ? error.message : "Failed to configure";
      return c.json({ error: message }, 400);
    }
  });

  /**
   * POST /api/remote-access/enable
   * Enable remote access (must be configured first).
   */
  app.post("/enable", async (c) => {
    try {
      await remoteAccessService.enable();
      await applyRelayChange(c);
      await recordAuthEvent(c, {
        event: "remote-access-enable",
        outcome: "success",
      });
      return c.json({ success: true });
    } catch (error) {
      await recordAuthEvent(c, {
        event: "remote-access-enable",
        outcome: "failure",
        reason: "rejected",
      });
      const message =
        error instanceof Error ? error.message : "Failed to enable";
      return c.json({ error: message }, 400);
    }
  });

  /**
   * POST /api/remote-access/disable
   * Disable remote access (keeps credentials and relay settings) and
   * disconnect from the relay until it is enabled again.
   */
  app.post("/disable", async (c) => {
    try {
      const refusal = refuseSelfDisconnect(c, { refusesLogins: true });
      if (refusal) return refusal;
      await remoteAccessService.disable();
      await applyRelayChange(c);
      await recordAuthEvent(c, {
        event: "remote-access-disable",
        outcome: "success",
      });
      return c.json({ success: true });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to disable";
      return c.json({ error: message }, 400);
    }
  });

  /**
   * POST /api/remote-access/clear
   * Clear the password and disable remote access.
   */
  app.post("/clear", async (c) => {
    try {
      const existingUsername = remoteAccessService.getUsername();
      const refusal = refuseSelfDisconnect(c, {
        endsLoginsOf: existingUsername,
        refusesLogins: true,
      });
      if (refusal) return refusal;

      const hadActiveRelay =
        remoteAccessService.getActiveRelayConfig() !== null;
      await remoteAccessService.clearCredentials();
      await applyAccountChange(c, hadActiveRelay, existingUsername);
      await recordAuthEvent(c, {
        event: "remote-access-clear",
        outcome: "success",
        account: existingUsername ?? undefined,
      });

      return c.json({ success: true });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to clear";
      return c.json({ error: message }, 400);
    }
  });

  /**
   * GET /api/remote-access/relay
   * Get relay configuration.
   */
  app.get("/relay", async (c) => {
    return c.json({
      relay: remoteAccessService.getRelayConfig(),
      enabled: remoteAccessService.isRelayEnabled(),
      savedRelayUrl: remoteAccessService.getSavedRelayUrl(),
    });
  });

  /** `{ enabled: false }`: keep the account and logins, use no relay. */
  const turnRelayOff = async (c: Context, body: JsonBody) => {
    if (body.url !== undefined || body.username !== undefined)
      throw new Error("Turning the relay off takes no url or username");
    if (!remoteAccessService.getUsername())
      throw new Error("Configure Remote Access before turning the relay off");
    const refusal = refuseSelfDisconnect(c, {
      dropsRelay: remoteAccessService.isRelayEnabled(),
    });
    if (refusal) return refusal;

    await remoteAccessService.setRelayEnabled(false);
    await applyRelayChange(c);
    await recordAuthEvent(c, {
      event: "remote-access-relay",
      outcome: "success",
      account: remoteAccessService.getUsername() ?? undefined,
      details: { change: "disable" },
    });
    return c.json({ success: true });
  };

  /**
   * PUT /api/remote-access/relay
   * Set the relay URL and username, or switch to Direct-only mode.
   * Body: { url: string, username: string, enabled?: true } or
   *       { enabled: false }
   */
  app.put("/relay", async (c) => {
    try {
      const body = await readJsonObject(c);
      const enabled = optionalField(body, "enabled", "boolean");
      if (enabled === false) return await turnRelayOff(c, body);

      const url = optionalField(body, "url", "string");
      const username = optionalField(body, "username", "string");
      if (!url || !username) throw new Error("URL and username are required");
      const relayUrl = normalizeRelayUrl(url);
      requireOwnerUsername(username);

      const configured = remoteAccessService.isConfigured();
      const existingUsername = remoteAccessService.getUsername();
      // An older client reads "no relay" as "not set up yet" and offers to
      // add one, which its user may not know they had turned off.
      if (
        configured &&
        !remoteAccessService.isRelayEnabled() &&
        enabled !== true
      ) {
        return c.json(
          {
            error:
              "This server is in Direct-only mode. Update this client, or enable the relay explicitly.",
            reason: "direct-only",
          },
          409,
        );
      }
      // The password's verifier belongs to one username.
      if (configured && username !== existingUsername) {
        throw new Error(
          "Changing the username needs a new password. Set both together.",
        );
      }

      const refusal = refuseSelfDisconnect(c, {
        dropsRelay: dropsRelay(relayUrl, username),
      });
      if (refusal) return refusal;

      const hadActiveRelay =
        remoteAccessService.getActiveRelayConfig() !== null;
      await remoteAccessService.setRelayConfig({ url: relayUrl, username });
      if (existingUsername !== username)
        await applyAccountChange(c, hadActiveRelay, existingUsername, username);
      else await applyRelayChange(c);
      await recordAuthEvent(c, {
        event: "remote-access-relay",
        outcome: "success",
        account: username,
        details: { change: "set", url: relayUrl.slice(0, 200) },
      });

      return c.json({ success: true });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to set relay config";
      return c.json({ error: message }, 400);
    }
  });

  /**
   * DELETE /api/remote-access/relay
   * Remove the Remote Access account: relay, username and password.
   */
  app.delete("/relay", async (c) => {
    try {
      const existingUsername = remoteAccessService.getUsername();
      const refusal = refuseSelfDisconnect(c, {
        endsLoginsOf: existingUsername,
        dropsRelay: remoteAccessService.isRelayEnabled(),
      });
      if (refusal) return refusal;

      const hadActiveRelay =
        remoteAccessService.getActiveRelayConfig() !== null;
      await remoteAccessService.clearRelayConfig();
      await applyAccountChange(c, hadActiveRelay, existingUsername);
      await recordAuthEvent(c, {
        event: "remote-access-relay",
        outcome: "success",
        account: existingUsername ?? undefined,
        details: { change: "clear" },
      });

      return c.json({ success: true });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to clear relay config";
      return c.json({ error: message }, 400);
    }
  });

  /**
   * GET /api/remote-access/relay/status
   * Get relay client connection status.
   */
  app.get("/relay/status", (c) => {
    if (!relayClientService) {
      return c.json({
        status: "disconnected" as const,
        error: null,
        reconnectAttempts: 0,
      });
    }
    const state = relayClientService.getState();
    return c.json({
      status: state.status,
      error: state.error ?? null,
      reconnectAttempts: state.reconnectAttempts,
    });
  });

  /**
   * GET /api/remote-access/sessions
   * List all active remote sessions.
   */
  app.get("/sessions", (c) => {
    if (!remoteSessionService) {
      return c.json({ sessions: [] });
    }
    const sessions = remoteSessionService.listSessions();
    return c.json({ sessions });
  });

  /**
   * DELETE /api/remote-access/sessions/:sessionId
   * Revoke a specific session.
   */
  app.delete("/sessions/:sessionId", async (c) => {
    if (!remoteSessionService) {
      return c.json({ error: "Session service not available" }, 500);
    }
    const sessionId = c.req.param("sessionId");
    const refusal = refuseSelfDisconnect(c, { endsLogin: sessionId });
    if (refusal) return refusal;
    await remoteSessionService.deleteSession(sessionId);
    return c.json({ success: true });
  });

  /**
   * DELETE /api/remote-access/sessions
   * Revoke all sessions.
   */
  app.delete("/sessions", async (c) => {
    if (!remoteSessionService) {
      return c.json({ error: "Session service not available" }, 500);
    }
    const username = remoteAccessService.getUsername();
    if (username) {
      const refusal = refuseSelfDisconnect(c, { endsLoginsOf: username });
      if (refusal) return refusal;
      const count = await remoteSessionService.invalidateUserSessions(username);
      return c.json({ success: true, revokedCount: count });
    }
    return c.json({ success: true, revokedCount: 0 });
  });

  return app;
}
