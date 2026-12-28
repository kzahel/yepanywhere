/**
 * CLI setup commands for headless authentication configuration.
 *
 * These commands allow setting up auth without the web interface,
 * useful for headless/automated deployments.
 */

import {
  DEFAULT_RELAY_URL,
  type RelayServerRejected,
  isRelayServerRegistered,
  isRelayServerRejected,
  normalizeRelayUrl,
} from "@yep-anywhere/shared";
import { WebSocket } from "ws";
import { AuthService } from "./auth/AuthService.js";
import { LimitedUsersService } from "./auth/LimitedUsersService.js";
import { getDataDir } from "./config.js";
import {
  RemoteAccessService,
  remoteAccessUsernameError,
} from "./remote-access/RemoteAccessService.js";
import { RemoteSessionService } from "./remote-access/RemoteSessionService.js";
import {
  configureAuthAudit,
  recordAuthEvent,
} from "./security/authAuditLog.js";
import { InstallService } from "./services/InstallService.js";

/** Timeout for relay registration check (ms) */
const RELAY_TIMEOUT_MS = 10_000;

export interface SetupAuthOptions {
  password: string;
}

export interface SetupRemoteAccessOptions {
  username: string;
  password: string;
  relayUrl?: string;
  /** Direct connections only: contact and save no relay. */
  noRelay?: boolean;
}

/**
 * Set up local cookie-based authentication.
 * Creates or updates the password in auth.json.
 */
export async function setupAuth(options: SetupAuthOptions): Promise<void> {
  const { password } = options;

  if (!password || password.length < 6) {
    throw new Error("Password must be at least 6 characters");
  }

  const dataDir = getDataDir();
  const authService = new AuthService({ dataDir });
  await authService.initialize();

  await authService.enableAuth(password);
  // The one path that replaces the owner password without the old one.
  configureAuthAudit(dataDir);
  await recordAuthEvent(undefined, {
    event: "password-reset-cli",
    outcome: "success",
    account: "owner",
  });
  console.log("Local authentication configured successfully.");
  console.log(`Auth file: ${authService.getFilePath()}`);
}

/**
 * End the owner's logins a server saved to disk. A running server keeps its
 * own copy until it restarts.
 */
async function endSavedOwnerLogins(
  dataDir: string,
  usernames: (string | null)[],
): Promise<void> {
  const sessions = new RemoteSessionService({
    dataDir,
    // Only reads and updates a file that is already there.
    persistSessionsToDisk: true,
  });
  await sessions.initialize();
  try {
    for (const username of new Set(usernames))
      if (username) await sessions.invalidateUserSessions(username);
  } finally {
    sessions.shutdown();
  }
}

/**
 * Set up remote access with SRP authentication, enabled at once. With a relay,
 * its registration is checked first, so a refused one leaves an existing setup
 * as it was; without one, nothing is contacted.
 */
export async function setupRemoteAccess(
  options: SetupRemoteAccessOptions,
): Promise<void> {
  const { username, password, noRelay = false } = options;

  // Validate inputs
  const usernameError = remoteAccessUsernameError(username);
  if (usernameError) throw new Error(usernameError);
  if (!password || password.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }
  if (noRelay && options.relayUrl !== undefined) {
    throw new Error("Choose either a relay URL or no relay, not both");
  }
  const relayUrl = normalizeRelayUrl(options.relayUrl ?? DEFAULT_RELAY_URL);

  const dataDir = getDataDir();
  const remoteAccessService = new RemoteAccessService({ dataDir });
  await remoteAccessService.initialize();
  const existingUsername = remoteAccessService.getUsername();

  // A limited user's saved logins would become the owner's. Keeping the name
  // the owner already has is no change (remote-access/routes.ts).
  const limitedUsersService = new LimitedUsersService({ dataDir });
  await limitedUsersService.initialize();
  if (
    username !== existingUsername &&
    limitedUsersService.hasUsername(username)
  ) {
    throw new Error(`Username "${username}" is already used by a limited user`);
  }

  if (!noRelay) {
    const installService = new InstallService({ dataDir });
    await installService.initialize();
    console.log("Verifying username availability with relay...");
    const result = await verifyRelayRegistration({
      relayUrl,
      username,
      installId: installService.getInstallId(),
    });
    if (!result.success) {
      throw new Error(`Relay registration failed: ${result.error}`);
    }
  }

  await remoteAccessService.configure(
    password,
    noRelay
      ? { username, relayEnabled: false }
      : { username, relayEnabled: true, relayUrl },
  );
  await endSavedOwnerLogins(dataDir, [existingUsername, username]);
  configureAuthAudit(dataDir);
  await recordAuthEvent(undefined, {
    event: "remote-access-configure",
    outcome: "success",
    account: username,
    details: { mode: noRelay ? "direct-only" : "relay", via: "cli" },
  });

  console.log("Remote access configured successfully.");
  console.log(`Username: ${username}`);
  if (noRelay) {
    console.log("Relay: none (direct connections only)");
    console.log(
      "Clients connect directly to this server's /api/ws, such as ws://<host>:<port>/api/ws.",
    );
  } else {
    console.log(`Relay configured: ${relayUrl}`);
    console.log(
      `You can now connect via: ${relayUrl.replace("/ws", "")}/${username}`,
    );
  }
  console.log(
    "Restart Yep Anywhere if it is running; it reads this setup only at startup.",
  );
}

interface VerifyResult {
  success: boolean;
  error?: string;
}

/**
 * Verify that a username can be registered with the relay.
 * Connects to the relay, sends registration, and waits for response.
 */
async function verifyRelayRegistration(options: {
  relayUrl: string;
  username: string;
  installId: string;
}): Promise<VerifyResult> {
  const { relayUrl, username, installId } = options;

  return new Promise((resolve) => {
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        ws.close();
        resolve({ success: false, error: "Relay connection timeout" });
      }
    }, RELAY_TIMEOUT_MS);

    const ws = new WebSocket(relayUrl);

    ws.on("open", () => {
      // Send registration message
      const register = {
        type: "server_register",
        username,
        installId,
      };
      ws.send(JSON.stringify(register));
    });

    ws.on("message", (data: Buffer) => {
      if (resolved) return;

      try {
        const msg = JSON.parse(data.toString("utf-8"));

        if (isRelayServerRegistered(msg)) {
          resolved = true;
          clearTimeout(timeout);
          ws.close();
          resolve({ success: true });
        } else if (isRelayServerRejected(msg)) {
          resolved = true;
          clearTimeout(timeout);
          ws.close();

          const rejected = msg as RelayServerRejected;
          if (rejected.reason === "username_taken") {
            resolve({
              success: false,
              error: `Username "${username}" is already registered by another server`,
            });
          } else if (rejected.reason === "invalid_username") {
            resolve({
              success: false,
              error: `Invalid username format: "${username}"`,
            });
          } else {
            resolve({
              success: false,
              error: `Registration rejected: ${rejected.reason}`,
            });
          }
        }
      } catch {
        // Ignore parse errors
      }
    });

    ws.on("error", (error: Error) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({
          success: false,
          error: `Connection error: ${error.message}`,
        });
      }
    });

    ws.on("close", () => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({ success: false, error: "Connection closed unexpectedly" });
      }
    });
  });
}
