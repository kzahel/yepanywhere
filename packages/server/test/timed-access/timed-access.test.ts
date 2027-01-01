import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type TimedAccessDefinition,
  type TimedAccessSettings,
  parseTimedAccessSettings,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIdleSweeps } from "../../src/lib/processIdleSweep.js";
import { createTimedAccessRoutes } from "../../src/routes/timed-access.js";
import {
  TimedAccessService,
  parseExpiry,
} from "../../src/timed-access/TimedAccessService.js";
import { writeAskpass } from "../../src/timed-access/askpass.js";
import {
  parseWaitArguments,
  runAccessCommand,
  waitForAccess,
} from "../../src/timed-access/cli.js";
import { readCertificateValidity } from "../../src/timed-access/ssh-certificate.js";
import { startWaitServer } from "../../src/timed-access/wait-server.js";
import { waitSocketPath } from "../../src/timed-access/wait-protocol.js";
import { type BusEvent, EventBus } from "../../src/watcher/EventBus.js";

const run = promisify(execFile);
const CODE = "493817";
const posix = process.platform !== "win32";

/** An ed25519 certificate with these dates; every other field is filler. */
function certificate(validAfter: number, validBefore: bigint): string {
  const field = (value: string | Buffer) => {
    const body = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, body]);
  };
  const type = "ssh-ed25519-cert-v01@openssh.com";
  const dates = Buffer.alloc(16);
  dates.writeBigUInt64BE(BigInt(validAfter), 0);
  dates.writeBigUInt64BE(validBefore, 8);
  const blob = Buffer.concat([
    field(type),
    field(Buffer.alloc(32, 1)),
    field(Buffer.alloc(32, 2)),
    Buffer.alloc(12),
    field("window"),
    field(field("user")),
    dates,
  ]);
  return `${type} ${blob.toString("base64")} comment\n`;
}

let directory: string;
let stored: TimedAccessSettings;
let events: BusEvent[];
let service: TimedAccessService;
let certificatePath: string;
const nowSeconds = () => Math.floor(Date.now() / 1000);

function access(
  change: Partial<TimedAccessDefinition> = {},
): TimedAccessDefinition {
  return {
    id: "dev",
    label: "Dev",
    status: { kind: "ssh-certificate", path: certificatePath },
    openCommand: `cp "${join(directory, "next")}" "${certificatePath}"`,
    codeDigits: 6,
    defaultHours: 2,
    maxHours: 12,
    ...change,
  };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "timed-access-"));
  certificatePath = join(directory, "window-cert.pub");
  await writeFile(
    join(directory, "next"),
    certificate(nowSeconds() - 60, BigInt(nowSeconds() + 7200)),
  );
  stored = { enabled: true, accesses: [access()] };
  const seen: BusEvent[] = [];
  events = seen;
  const eventBus = new EventBus();
  eventBus.subscribe((event) => seen.push(event));
  service = new TimedAccessService({
    now: () => Date.now(),
    settings: {
      getSetting: (() => stored) as never,
      updateSettings: (async (update: { timedAccess: TimedAccessSettings }) => {
        stored = update.timedAccess;
      }) as never,
    },
    eventBus,
    askpassPath: () => writeAskpass(directory),
  });
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("certificate dates", () => {
  it("reads the window, including one without an end", () => {
    expect(readCertificateValidity(certificate(1000, 2000n))).toEqual({
      validAfter: 1_000_000,
      validBefore: 2_000_000,
    });
    expect(
      readCertificateValidity(certificate(0, 0xffff_ffff_ffff_ffffn)),
    ).toEqual({ validAfter: 0, validBefore: null });
  });

  it.each([
    "",
    "ssh-ed25519 AAAA",
    "ssh-ed25519-cert-v01@openssh.com AAAAIHNz",
  ])("reads nothing from %j", (text) =>
    expect(readCertificateValidity(text)).toBeNull(),
  );

  it.runIf(posix).each([
    ["ed25519", []],
    ["rsa", ["-b", "1024"]],
    ["ecdsa", []],
  ])("agrees with ssh-keygen for %s", async (type, options) => {
    const key = join(directory, `key-${type}`);
    const authority = join(directory, `ca-${type}`);
    await run("ssh-keygen", [
      "-q",
      "-t",
      type,
      ...options,
      "-N",
      "",
      "-f",
      key,
    ]);
    await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", authority]);
    await run("ssh-keygen", [
      ...["-q", "-s", authority, "-I", "window", "-n", "user"],
      ...["-V", "0x3e8:0x7d0", `${key}.pub`],
    ]);
    const text = await readFile(`${key}-cert.pub`, "utf8");
    expect(readCertificateValidity(text)).toEqual({
      validAfter: 1_000_000,
      validBefore: 2_000_000,
    });
  });
});

describe("settings", () => {
  it("round-trips a complete access and refuses unusable ones", () => {
    expect(parseTimedAccessSettings(stored)).toEqual({
      ok: true,
      settings: stored,
    });
    for (const change of [
      { id: "Dev box" },
      { label: " " },
      { openCommand: "" },
      { codeVariable: "A=B" },
      { codeDigits: 3 },
      { defaultHours: 13 },
      { status: { kind: "ssh-certificate", path: "" } as const },
    ])
      expect(
        parseTimedAccessSettings({
          enabled: true,
          accesses: [access(change)],
        }).ok,
      ).toBe(false);
    expect(
      parseTimedAccessSettings({
        enabled: true,
        accesses: [access(), access()],
      }).ok,
    ).toBe(false);
  });

  it("reads an end date from a check command's last line", () => {
    expect(parseExpiry("Master running\n1893456000\n")).toBe(1_893_456_000_000);
    expect(parseExpiry("2030-01-01T00:00:00Z")).toBe(1_893_456_000_000);
    expect(parseExpiry("Master running (pid=12)")).toBeNull();
  });
});

describe.runIf(posix)("opening", () => {
  it("opens with the code and releases the command that waited", async () => {
    const abort = new AbortController();
    const waiting = service.wait("dev", {
      sessionId: "session-1",
      signal: abort.signal,
    });
    await expect
      .poll(async () => (await service.snapshot()).accesses[0]?.request)
      .toMatchObject({ waiting: 1, sessionIds: ["session-1"] });
    expect(await service.open("dev", CODE)).toEqual({ ok: true });
    expect(await waiting).toMatchObject({ state: "open" });
    const [state] = (await service.snapshot()).accesses;
    expect(state).toMatchObject({ open: true, request: null, error: null });
    expect(state?.expiresAt).toBeGreaterThan(Date.now() + 7_000_000);
  });

  it("gives ssh the code, but never as a passphrase", async () => {
    stored = {
      enabled: true,
      accesses: [
        access({
          codeVariable: "MY_CODE",
          openCommand: [
            `cd "${directory}"`,
            `"$SSH_ASKPASS" "Verification code: " > asked`,
            `"$SSH_ASKPASS" "Enter passphrase for key: " > refused`,
            `"$SSH_ASKPASS" "Enter PIN for ED25519-SK key /k: " >> refused`,
            `printf '%s %s' "$MY_CODE" "$YEP_ACCESS_HOURS" > variables`,
            "cp next window-cert.pub",
          ].join("; "),
        }),
      ],
    };
    expect(await service.open("dev", CODE, 5)).toEqual({ ok: true });
    const read = (name: string) => readFile(join(directory, name), "utf8");
    expect(await read("asked")).toBe(`${CODE}\n`);
    expect(await read("refused")).toBe("");
    expect(await read("variables")).toBe(`${CODE} 5`);
  });

  it("reports a failure without the code, and keeps the question", async () => {
    stored = {
      enabled: true,
      accesses: [
        access({ openCommand: 'echo "refused $YEP_ACCESS_CODE" >&2; exit 3' }),
      ],
    };
    const abort = new AbortController();
    const waiting = service.wait("dev", { signal: abort.signal });
    const routes = createTimedAccessRoutes(service);
    const response = await routes.request("/dev/open", {
      method: "POST",
      body: JSON.stringify({ code: CODE }),
    });
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).toContain("refused ••••••");
    expect(JSON.parse(text).snapshot.accesses[0].request.waiting).toBe(1);
    expect(text + JSON.stringify(events)).not.toContain(CODE);
    abort.abort();
    expect(await waiting).toEqual({ state: "unavailable" });
  });

  it("spends one code at a time", async () => {
    stored = {
      enabled: true,
      accesses: [access({ openCommand: `sleep 0.2; ${access().openCommand}` })],
    };
    const first = service.open("dev", CODE);
    expect(await service.open("dev", "111111")).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(await first).toEqual({ ok: true });
  });

  it("does not wait for a connection left running in the background", async () => {
    stored = {
      enabled: true,
      accesses: [access({ openCommand: `sleep 20 & ${access().openCommand}` })],
    };
    const started = Date.now();
    expect(await service.open("dev", CODE)).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe.runIf(posix)("keeping up with the host", () => {
  const flag = () => join(directory, "flag");
  const waitFor = (id = "dev") =>
    service.wait(id, { signal: new AbortController().signal });

  it("does not judge an opening by a check that began before it", async () => {
    // The check reads the state first and answers late, as a slow host does.
    stored.accesses = [
      access({
        status: {
          kind: "command",
          command: `test -e "${flag()}"; result=$?; sleep 0.5; exit $result`,
        },
        openCommand: `sleep 0.1; touch "${flag()}"`,
      }),
    ];
    const early = service.snapshot();
    expect(await service.open("dev", CODE)).toEqual({ ok: true });
    await early;
    expect((await service.snapshot()).accesses[0]?.open).toBe(true);
  });

  it("releases a command when the access is opened elsewhere", async () => {
    const waiting = waitFor();
    await expect
      .poll(() => events.some((event) => event.type === "timed-access-changed"))
      .toBe(true);
    await writeFile(
      certificatePath,
      await readFile(join(directory, "next"), "utf8"),
    );
    // Nothing else asks the service for its state.
    runIdleSweeps(Date.now());
    expect(await waiting).toMatchObject({ state: "open" });
  });

  it("withdraws a question nobody answered for an hour", async () => {
    const abort = new AbortController();
    const waiting = service.wait("dev", { signal: abort.signal });
    await expect.poll(() => events.length).toBeGreaterThan(0);
    abort.abort();
    await waiting;
    runIdleSweeps(Date.now());
    expect(events.at(-1)).toMatchObject({
      snapshot: { accesses: [{ request: { waiting: 0 } }] },
    });
    const later = Date.now() + 61 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const before = events.length;
    runIdleSweeps(later);
    vi.restoreAllMocks();
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({
      snapshot: { accesses: [{ request: null }] },
    });
  });

  it("announces the window of the settings just saved", async () => {
    await service.open("dev", CODE);
    events.length = 0;
    await service.configure({
      enabled: true,
      accesses: [
        access({
          status: { kind: "ssh-certificate", path: join(directory, "none") },
        }),
      ],
    });
    expect(events.at(-1)).toMatchObject({
      snapshot: { accesses: [{ open: false, expiresAt: null }] },
    });
  });

  it("tells pages when a check finds the access closed again", async () => {
    await service.open("dev", CODE);
    await rm(certificatePath);
    events.length = 0;
    await service.snapshot();
    expect(events).toHaveLength(1);
    await service.snapshot();
    expect(events).toHaveLength(1);
  });

  it("marks its own commands, so their ssh never waits for itself", async () => {
    stored.accesses = [
      access({
        openCommand: `printf %s "$YEP_ACCESS_COMMAND" > "${flag()}"; ${access().openCommand}`,
      }),
    ];
    await service.open("dev", CODE);
    expect(await readFile(flag(), "utf8")).toBe("1");
    vi.stubEnv("YEP_ACCESS_COMMAND", "1");
    vi.stubEnv("YEP_DATA_DIR", directory);
    const asked = vi.spyOn(service, "wait");
    const server = await startWaitServer(directory, service);
    try {
      expect(await runAccessCommand(["wait", "dev"])).toBe(1);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await server?.close();
    }
  });
});

describe.runIf(posix)("revoking", () => {
  const close = () =>
    createTimedAccessRoutes(service).request("/dev/close", { method: "POST" });

  it("closes an open access at once, without a code", async () => {
    stored.accesses = [access({ closeCommand: `rm "${certificatePath}"` })];
    await service.open("dev", CODE);
    expect((await service.snapshot()).accesses[0]?.canClose).toBe(true);
    const response = await close();
    expect(response.status).toBe(200);
    expect((await response.json()).snapshot.accesses[0]).toMatchObject({
      open: false,
      expiresAt: null,
      busy: null,
      error: null,
    });
  });

  it("says so when the access is still open", async () => {
    stored.accesses = [access({ closeCommand: "true" })];
    await service.open("dev", CODE);
    const response = await close();
    expect(response.status).toBe(502);
    expect((await response.json()).snapshot.accesses[0]).toMatchObject({
      open: true,
      error: { during: "close" },
    });
    stored.accesses = [
      access({ closeCommand: "echo no such host >&2; exit 4" }),
    ];
    await close();
    expect((await service.snapshot()).accesses[0]?.error).toEqual({
      during: "close",
      text: "no such host",
    });
  });

  it("is refused without a closing command, or while opening", async () => {
    expect((await service.snapshot()).accesses[0]?.canClose).toBe(false);
    expect((await close()).status).toBe(400);
    stored.accesses = [
      access({
        openCommand: `sleep 0.3; ${access().openCommand}`,
        closeCommand: "true",
      }),
    ];
    const opening = service.open("dev", CODE);
    expect((await close()).status).toBe(409);
    expect(await opening).toEqual({ ok: true });
  });
});

describe("routes", () => {
  it.each(["12345", "1234567", "12345a", "$(id)"])(
    "refuses the code %j before running anything",
    async (code) => {
      const response = await createTimedAccessRoutes(service).request(
        "/dev/open",
        { method: "POST", body: JSON.stringify({ code }) },
      );
      expect(response.status).toBe(400);
      expect((await service.snapshot()).accesses[0]?.open).toBe(false);
    },
  );

  it("shows browsers no command or path", async () => {
    const text = await (
      await createTimedAccessRoutes(service).request("/status")
    ).text();
    expect(text).not.toContain(directory);
    expect(text).not.toContain("openCommand");
  });

  it("releases commands when their access is removed or turned off", async () => {
    const waiting = service.wait("dev", {
      signal: new AbortController().signal,
    });
    await expect
      .poll(
        async () => (await service.snapshot()).accesses[0]?.request?.waiting,
      )
      .toBe(1);
    await service.configure({ enabled: false, accesses: [access()] });
    expect(await waiting).toEqual({ state: "unavailable" });
  });
});

describe.runIf(posix)("waiting commands", () => {
  const ask = (timeout: number, onWaiting: () => void, id = "dev") =>
    waitForAccess(
      waitSocketPath(directory),
      { version: 1, access: id, sessionId: "session-1" },
      timeout,
      onWaiting,
    );

  it("waits through the private socket until the user answers", async () => {
    const server = await startWaitServer(directory, service);
    try {
      expect((await stat(waitSocketPath(directory))).mode & 0o777).toBe(0o600);
      // A second server on this data directory must not take the socket over.
      expect(await startWaitServer(directory, service)).toBeNull();
      await new Promise<void>((asked, reject) => {
        void ask(10_000, asked).then(async (ending) => {
          expect(ending).toBe("open");
        }, reject);
      });
      await service.open("dev", CODE);
      expect(await ask(10_000, () => undefined)).toBe("open");
      expect(await ask(10_000, () => undefined, "other")).toBe("unavailable");
    } finally {
      await server?.close();
    }
    expect(await ask(10_000, () => undefined)).toBe("unreachable");
  });

  it("passes on a refusal, and keeps an unanswered question on screen", async () => {
    const server = await startWaitServer(directory, service);
    try {
      expect(await ask(150, () => undefined)).toBe("timeout");
      await expect
        .poll(
          async () => (await service.snapshot()).accesses[0]?.request?.waiting,
        )
        .toBe(0);
      const ending = ask(10_000, () => service.decline("dev"));
      expect(await ending).toBe("declined");
      expect((await service.snapshot()).accesses[0]?.request).toBeNull();
    } finally {
      await server?.close();
    }
  });

  it("reads its arguments strictly", () => {
    expect(
      parseWaitArguments(["wait", "dev", "--session-only", "--timeout", "5"]),
    ).toEqual({ access: "dev", sessionOnly: true, timeoutSeconds: 5 });
    expect(parseWaitArguments(["wait", "dev", "--timeout", "x"])).toBeNull();
    expect(parseWaitArguments(["open", "dev"])).toBeNull();
  });
});
