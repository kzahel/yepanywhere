import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
} from "@yep-anywhere/shared";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ProviderRuntimeHost } from "../../../../../scripts/provider-runtime-host.mjs";
import { PI_EFFORT_RETRY_COMMAND } from "../../../src/sdk/providers/pi-effort-retry.js";

const root = await mkdtemp(
  join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ya-detached-"),
);
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

// paths.ts captures the temp directory at import time. Keep both launch
// processes away from the real No project workspace.
for (const variable of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(variable, root);
const {
  DETACHED_PROJECT_PATH,
  canonicalizeProjectPath,
  encodeProjectId,
  ensureDetachedProjectDirectory,
  limitedDetachedProjectPath,
} = await import("../../../src/projects/paths.js");
const { missingProjectFolder } = await import(
  "../../../src/projects/launch-project.js"
);
const { ProjectScanner } = await import("../../../src/projects/scanner.js");
const { getProvider } = await import("../../../src/sdk/providers/index.js");
const { closeProviderRuntimeHostRegistration, initializeProviderRuntimeHost } =
  await import("../../../src/sdk/providers/provider-runtime-host.js");
const { prepareProviderSessionSandbox } = await import(
  "../../../src/supervisor/provider-launch-admission.js"
);

const privatePath = limitedDetachedProjectPath("test user");
const ordinaryPath = join(root, "ordinary-project");

beforeAll(async () => {
  expect(dirname(DETACHED_PROJECT_PATH)).toBe(await realpath(root));
});

it("recreates the shared and private detached directories with private modes", async () => {
  for (const path of [DETACHED_PROJECT_PATH, privatePath]) {
    await mkdir(path, { recursive: true });
    await rm(DETACHED_PROJECT_PATH, { recursive: true });
    expect(await ensureDetachedProjectDirectory(path)).toBe(true);
    const directories =
      path === privatePath
        ? [path, dirname(path), DETACHED_PROJECT_PATH]
        : [path];
    for (const directory of directories) {
      const info = await stat(directory);
      expect(info.isDirectory()).toBe(true);
      if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700);
    }
  }
});

it("leaves ordinary missing paths absent, including paths resembling a detached workspace", async () => {
  const paths = [
    ordinaryPath,
    join(privatePath, "nested"),
    ...(process.platform === "win32"
      ? []
      : [DETACHED_PROJECT_PATH + "\\users\\name"]),
  ];
  for (const path of paths) {
    expect(await ensureDetachedProjectDirectory(path)).toBe(false);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("allows a missing detached directory through project lookup and resume checks", async () => {
  await rm(DETACHED_PROJECT_PATH, { recursive: true, force: true });
  const scanner = new ProjectScanner({
    projectsDir: join(root, "transcripts"),
    enableCodex: false,
    enableGemini: false,
  });
  try {
    expect(
      await scanner.getOrCreateProject(encodeProjectId(privatePath)),
    ).toMatchObject({ path: canonicalizeProjectPath(privatePath) });
    expect(await missingProjectFolder(privatePath)).toBeUndefined();
    await expect(stat(privatePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await scanner.getOrCreateProject(encodeProjectId(ordinaryPath)),
    ).toBeNull();
    expect(await missingProjectFolder(ordinaryPath)).toMatchObject({
      reason: "project-folder-missing",
    });
  } finally {
    await scanner.dispose();
  }
});

it.skipIf(process.platform !== "linux")(
  "restores the directory before project-write sandbox preflight",
  async () => {
    await rm(DETACHED_PROJECT_PATH, { recursive: true, force: true });
    const options = {
      provider: "claude",
      level: "project-write",
      stateKey: "invalid/key",
    } as const;
    // State key validation follows the sandbox's realpath check and needs no Bubblewrap.
    await expect(
      prepareProviderSessionSandbox({ ...options, projectPath: privatePath }),
    ).rejects.toThrow("Invalid session sandbox state key");
    expect((await stat(privatePath)).isDirectory()).toBe(true);
    await expect(
      prepareProviderSessionSandbox({ ...options, projectPath: ordinaryPath }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(ordinaryPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

async function exerciseLaunch(owner: "local" | "host") {
  const cli = join(root, "pi.cjs");
  await writeFile(
    cli,
    `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log("1.10.0");
  process.exit(0);
}
const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type } = JSON.parse(line);
  const data = type === "get_state"
    ? { sessionId: "pi-detached", sessionFile, isStreaming: false }
    : { commands: [{ name: ${JSON.stringify(PI_EFFORT_RETRY_COMMAND)}, source: "extension" }] };
  console.log(JSON.stringify({ type: "response", id, command: type, success: true, data }));
});
`,
    { mode: 0o755 },
  );
  const agentDir = join(root, "pi-agent");
  vi.stubEnv("PI_EXECUTABLE", cli);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
  const storagePath = join(agentDir, "sessions");
  await mkdir(storagePath, { recursive: true });
  const storageScope = await realpath(storagePath);
  const nativeId = parseNativeSessionId("pi-detached");
  const filePath = join(storageScope, "session.jsonl");
  await writeFile(
    filePath,
    JSON.stringify({ type: "session", id: nativeId, cwd: privatePath }) + "\n",
  );
  const provider = getProvider("pi")!;
  expect(provider.runtimeOwner).toBe(owner);

  await mkdir(privatePath, { recursive: true });
  await rm(DETACHED_PROJECT_PATH, { recursive: true });
  const launch = (cwd: string) =>
    provider.startSession({
      cwd,
      publicSessionId: parseYaSessionId(randomUUID()),
      resumeSessionId: nativeId,
      nativeResumeSource: {
        native: nativeSessionRef("pi", storageScope, nativeId),
        filePath,
        projectId: encodeProjectId(privatePath),
      },
    });
  const session = await launch(privatePath);
  try {
    expect((await session.iterator.next()).value).toMatchObject({
      type: "system",
      subtype: "init",
      session_id: "pi-detached",
    });
    expect((await stat(privatePath)).isDirectory()).toBe(true);
  } finally {
    await session.abort();
  }

  await mkdir(ordinaryPath);
  await rm(ordinaryPath, { recursive: true });
  await expect(launch(ordinaryPath)).rejects.toThrow(
    /ENOENT.*ordinary-project/,
  );
  await expect(stat(ordinaryPath)).rejects.toMatchObject({ code: "ENOENT" });
}

it("launches in process after the detached cwd is deleted", async () => {
  await exerciseLaunch("local");
});

it.skipIf(!["linux", "darwin"].includes(process.platform))(
  "launches through the real runtime worker after the detached cwd is deleted",
  // Two real worker startups and shutdown exceeded 5 s in the full workspace run.
  { timeout: 15_000 },
  async () => {
    const socket = join(root, "host.sock");
    const host = new ProviderRuntimeHost({
      runtimeDir: root,
      controlSocketPath: socket,
      token: "detached-launch-test",
    });
    await host.start();
    vi.stubEnv("YEP_PROVIDER_RUNTIME_SOCKET", socket);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_TOKEN", "detached-launch-test");
    vi.stubEnv("YEP_SERVER_GENERATION", "detached-launch-test");
    try {
      expect(await initializeProviderRuntimeHost()).toBe(true);
      await exerciseLaunch("host");
    } finally {
      closeProviderRuntimeHostRegistration();
      await host.shutdown("detached launch test complete");
    }
  },
);
