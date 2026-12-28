import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteAccessService } from "../../src/remote-access/RemoteAccessService.js";

/** Runs before each state file is replaced. */
const { beforeWrite } = vi.hoisted(() => ({
  beforeWrite: { run: async () => {} },
}));
vi.mock("../../src/utils/writeFileAtomically.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/utils/writeFileAtomically.js")
    >();
  return {
    ...actual,
    writeFileAtomically: async (
      ...args: Parameters<typeof actual.writeFileAtomically>
    ) => {
      await beforeWrite.run();
      return actual.writeFileAtomically(...args);
    },
  };
});

describe("RemoteAccessService file permissions", () => {
  let service: RemoteAccessService;
  let testDir: string;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), "remote-access-test-"));
    service = new RemoteAccessService({ dataDir: testDir });
    await service.initialize();
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it("writes remote-access.json with 0600 permissions", async () => {
    if (process.platform === "win32") {
      return;
    }

    await service.setRelayConfig({
      url: "wss://relay.example.com/ws",
      username: "test-user",
    });

    const filePath = path.join(testDir, "remote-access.json");
    const stat = await fs.stat(filePath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("normalizes bare relay hosts to the websocket endpoint", async () => {
    await service.setRelayConfig({
      url: "relay.graehl.org",
      username: "test-user",
    });

    expect(service.getRelayConfig()).toEqual({
      url: "wss://relay.graehl.org/ws",
      username: "test-user",
    });
  });

  it("tightens permissions on existing remote-access.json files at startup", async () => {
    if (process.platform === "win32") {
      return;
    }

    const filePath = path.join(testDir, "remote-access.json");
    await fs.writeFile(
      filePath,
      JSON.stringify({ version: 1, enabled: false }, null, 2),
      "utf-8",
    );
    await fs.chmod(filePath, 0o644);

    const newService = new RemoteAccessService({ dataDir: testDir });
    await newService.initialize();

    const stat = await fs.stat(filePath);
    expect(stat.mode & 0o777).toBe(0o600);
  });
});

describe("RemoteAccessService account and relay mode", () => {
  const PASSWORD = "long-enough";
  const CUSTOM_RELAY = "wss://relay.example.com/ws";
  let testDir: string;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), "remote-access-mode-"));
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  const load = async () => {
    const service = new RemoteAccessService({ dataDir: testDir });
    await service.initialize();
    return service;
  };
  const filePath = () => path.join(testDir, "remote-access.json");
  const readFile = async () =>
    JSON.parse(await fs.readFile(filePath(), "utf8"));
  const writeFile = (state: unknown) =>
    fs.writeFile(filePath(), JSON.stringify(state), { mode: 0o600 });
  /** What a server from before Direct-only mode does with the file. */
  const olderServerConnectsTo = async () => (await readFile()).relay ?? null;

  it("keeps the account, across restarts, without a relay an older server would use", async () => {
    const service = await load();
    await service.configure(PASSWORD, {
      username: "alice",
      relayEnabled: true,
      relayUrl: "relay.example.com",
    });
    expect(await olderServerConnectsTo()).toEqual({
      url: CUSTOM_RELAY,
      username: "alice",
    });
    const credentials = service.getCredentials();

    await service.setRelayEnabled(false);
    expect(await olderServerConnectsTo()).toBeNull();

    const restarted = await load();
    expect(restarted.getConfig()).toEqual({
      enabled: true,
      configured: true,
      username: "alice",
      relayEnabled: false,
      savedRelayUrl: CUSTOM_RELAY,
    });
    expect(restarted.getCredentials()).toEqual(credentials);
    expect(restarted.getRelayConfig()).toBeNull();
    expect(restarted.getActiveRelayConfig()).toBeNull();

    // A new password keeps Direct-only mode and the saved relay.
    await restarted.configure("another-password");
    expect(await olderServerConnectsTo()).toBeNull();

    await restarted.setRelayEnabled(true);
    expect(restarted.getActiveRelayConfig()).toEqual({
      url: CUSTOM_RELAY,
      username: "alice",
    });
  });

  it("reads a file saved before Direct-only mode as relay mode", async () => {
    await writeFile({
      version: 1,
      enabled: true,
      credentials: {
        salt: "00",
        verifier: "00",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      relay: { url: CUSTOM_RELAY, username: "alice" },
    });
    const service = await load();
    expect(service.getConfig()).toEqual({
      enabled: true,
      configured: true,
      username: "alice",
      relayEnabled: true,
      savedRelayUrl: CUSTOM_RELAY,
    });
    expect(service.getActiveRelayConfig()?.username).toBe("alice");
  });

  it("follows what an older server changed in a newer file", async () => {
    const service = await load();
    await service.configure(PASSWORD, {
      username: "alice",
      relayEnabled: true,
      relayUrl: CUSTOM_RELAY,
    });
    const { relay, ...withoutRelay } = await readFile();

    // Removing the relay was how it removed the account.
    await writeFile(withoutRelay);
    expect((await load()).getConfig()).toMatchObject({
      enabled: false,
      configured: false,
      username: null,
      relayEnabled: false,
    });

    // It renames only the relay; the verifier is still for the old name.
    await writeFile({ ...withoutRelay, relay: { ...relay, username: "bob" } });
    expect((await load()).getConfig()).toMatchObject({
      enabled: false,
      configured: false,
      username: "bob",
    });

    // Direct-only mode saves no relay, so one beside it was set up later.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await writeFile({ ...withoutRelay, relayEnabled: false, relay });
      const upgraded = await load();
      expect(upgraded.getActiveRelayConfig()).toEqual(relay);
      expect(upgraded.isRelayEnabled()).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/older server/));
    } finally {
      warn.mockRestore();
    }
  });

  it("shows a change only once it is on disk", async () => {
    const service = await load();
    await service.configure(PASSWORD, {
      username: "alice",
      relayEnabled: false,
    });
    const before = [service.getConfig(), service.getCredentials()];
    const gate = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    beforeWrite.run = async () => {
      writing.resolve();
      await gate.promise;
    };
    try {
      const change = service.configure("another-password", {
        username: "bob",
        relayEnabled: true,
        relayUrl: CUSTOM_RELAY,
      });
      await writing.promise;
      expect([service.getConfig(), service.getCredentials()]).toEqual(before);
      gate.resolve();
      await change;
      expect(service.getActiveRelayConfig()?.username).toBe("bob");

      beforeWrite.run = async () => {
        throw new Error("disk full");
      };
      await expect(service.disable()).rejects.toThrow("disk full");
      expect(service.isEnabled()).toBe(true);
    } finally {
      beforeWrite.run = async () => {};
    }
  });

  it("carries credentials across a relay rename and rejects mismatched files", async () => {
    const service = await load();
    await service.configure(PASSWORD, {
      username: "alice",
      relayEnabled: true,
      relayUrl: CUSTOM_RELAY,
    });
    const oldCreds = service.getCredentials()!;
    await service.setRelayConfig({ url: CUSTOM_RELAY, username: "bob" });
    expect(service.isEnabled()).toBe(true);
    expect(service.getUsername()).toBe("bob");
    expect(service.getCredentials()).toEqual(oldCreds);
    expect(
      service.isCurrentOwnerLogin({
        username: "alice",
        principal: { kind: "owner", credentialSalt: oldCreds.salt },
      }),
    ).toBe(false);

    // A file on disk whose credential username mismatches the account username
    // is still rejected.
    const saved = await readFile();
    await fs.writeFile(
      filePath(),
      JSON.stringify({
        ...saved,
        credentials: {
          ...(saved.credentials as Record<string, unknown>),
          username: "alice",
        },
      }),
    );
    const reloaded = await load();
    expect(reloaded.isEnabled()).toBe(false);
    expect(reloaded.getCredentials()).toBeNull();
    await expect(reloaded.enable()).rejects.toThrow(/configure/);
  });

  it("applies overlapping changes whole and in order", async () => {
    const service = await load();
    await service.setRelayConfig({ url: CUSTOM_RELAY, username: "alice" });
    // Each password takes time to derive a verifier for.
    await Promise.all([
      service.configure(PASSWORD),
      service.configure(PASSWORD, { username: "bob" }),
      service.setRelayEnabled(false),
    ]);
    expect(service.getConfig()).toMatchObject({
      enabled: true,
      username: "bob",
      relayEnabled: false,
    });
    expect((await load()).getConfig()).toEqual(service.getConfig());
  });

  it("removes the whole account with the relay", async () => {
    const service = await load();
    await service.configure(PASSWORD, {
      username: "alice",
      relayEnabled: true,
      relayUrl: CUSTOM_RELAY,
    });
    await service.clearRelayConfig();
    expect(await readFile()).toEqual({
      version: 1,
      enabled: false,
      relayEnabled: false,
    });
    await expect(service.configure(PASSWORD)).rejects.toThrow(/relay/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "undoes a change it could not save",
    async () => {
      const service = await load();
      await service.configure(PASSWORD, {
        username: "alice",
        relayEnabled: false,
      });
      await fs.chmod(testDir, 0o500);
      try {
        await expect(
          service.setRelayEnabled(true, CUSTOM_RELAY),
        ).rejects.toThrow();
      } finally {
        await fs.chmod(testDir, 0o700);
      }
      expect(service.getRelayConfig()).toBeNull();
      await service.disable();
      expect((await load()).getConfig()).toEqual(service.getConfig());
    },
  );
});
