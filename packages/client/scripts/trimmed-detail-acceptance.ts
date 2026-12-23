/**
 * Acceptance and measurement of trimmed session loading (plan 199, step 5):
 * complete against `view=conversation` responses on generated sessions of four
 * providers, through an isolated server and the production client build.
 *
 *   pnpm perf:trimmed-detail [--quick] [--skip-browser] [--providers claude,pi]
 *
 * Owns its profile, port, processes and browser, and removes them. Results and
 * screenshots go to `.artifacts/trimmed-detail/`. Byte counts are exact for a
 * given corpus; times are diagnostic unless the host was idle.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser } from "@playwright/test";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { build } from "vite";
import {
  hostWindow,
  measuredHostSample,
  startHostEvidence,
} from "../../../scripts/perf-repro/active-session-metrics.mjs";
import { InstallService } from "../../server/src/services/InstallService.js";
import {
  CORPUS_PROVIDERS,
  type CorpusScale,
  type CorpusSession,
  writeTrimmedCorpus,
} from "../../server/test/utils/trimmed-session-corpus.js";
import {
  disposeYaServerProcess,
  restartYaServerProcess,
  startYaServerProcess,
  type YaServerProcess,
} from "../e2e/support/ya-server-process.js";
import { emitCapturePreview, writeCapturePreview } from "./artifact-capture";
import {
  byteCounts,
  checkSession,
  DetailApi,
  median,
  type Mode,
  sampleClient,
  sampleServer,
  type ServerSample,
  type SessionFacts,
} from "./trimmed-detail-api";
import {
  type BrowserRun,
  type ClientMode,
  compareVisits,
  readFresh,
  textDifference,
  typeWhileLive,
  type TypingRun,
  type ViewportName,
  VIEWPORTS,
  visitSession,
} from "./trimmed-detail-browser";
import {
  changedFiles,
  guardedNode,
  processesUsing,
} from "./trimmed-detail-isolation";

const clientRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(clientRoot, "..", "..");

const PROFILES = {
  recorded: {
    scale: {
      mixed: 1500,
      autonomous: 3000,
      "long-turn": 500,
      features: 300,
      deep: 3000,
      live: 600,
    } satisfies CorpusScale,
    // Three processes per mode, so three independent samples of each.
    rounds: 6,
    warm: 1,
    clientRepetitions: 3,
    viewports: ["desktop", "phone"] as ViewportName[],
    // One at a time, so that the latencies are not of each other's making.
    typists: 1,
  },
  quick: {
    scale: {
      mixed: 200,
      autonomous: 300,
      features: 120,
      deep: 900,
      live: 100,
    } satisfies CorpusScale,
    rounds: 2,
    warm: 1,
    clientRepetitions: 1,
    viewports: ["desktop"] as ViewportName[],
    typists: 4,
  },
};

const started = Date.now();
const log = (message: string) =>
  console.error(
    `[trimmed-detail ${((Date.now() - started) / 1000).toFixed(0)} s] ${message}`,
  );

/** Run several at a time; browser visits spend most of their time waiting. */
async function pooled<T>(
  jobs: readonly (() => Promise<T>)[],
  size: number,
): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < jobs.length) {
        const index = next++;
        results[index] = await jobs[index]!();
      }
    }),
  );
  return results;
}

/** The client's transcript code as one script for a blank page. */
async function buildProbe(): Promise<string> {
  const output = await build({
    configFile: false,
    root: clientRoot,
    logLevel: "error",
    // Library builds leave this to the bundle's consumer.
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: {
      conditions: ["source"],
      alias: {
        crypto: join(clientRoot, "src/lib/connection/browserCrypto.ts"),
      },
    },
    plugins: [
      {
        // The parity helpers share a module with assertions that need the test
        // runner and the server's augmenter; the probe uses neither.
        name: "unused-test-dependencies",
        enforce: "pre",
        resolveId: (id) =>
          id === "vitest" || id.includes("/server/src/")
            ? { id: `\0unused:${id}`, moduleSideEffects: false }
            : null,
        load: (id) =>
          id.startsWith("\0unused:")
            ? { code: "export default {};", syntheticNamedExports: true }
            : null,
      },
    ],
    build: {
      write: false,
      minify: true,
      lib: {
        entry: join(import.meta.dirname, "trimmed-detail-probe.ts"),
        formats: ["iife"],
        name: "trimmedDetailProbeBundle",
      },
    },
  });
  const [bundle] = [output].flat();
  if (!bundle || !("output" in bundle)) throw new Error("No probe bundle");
  return bundle.output[0].code;
}

async function buildClient(
  node: string,
  outDir: string,
  signal: AbortSignal,
): Promise<void> {
  const require = createRequire(join(clientRoot, "package.json"));
  const vite = join(
    dirname(require.resolve("vite/package.json")),
    "bin/vite.js",
  );
  const child = spawn(
    node,
    [vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"],
    {
      cwd: clientRoot,
      stdio: ["ignore", "ignore", "inherit"],
      signal,
      env: {
        ...process.env,
        VITE_DISABLE_ONBOARDING: "true",
        VITE_DISABLE_CLI_UPDATE_NOTIFICATIONS: "true",
      },
    },
  );
  // An abort also raises "error", but the process is gone only at "close".
  let failure: unknown;
  child.on("error", (error) => {
    failure = error;
  });
  const status = await new Promise((done) => {
    child.on("close", (code, signal) => done(failure ?? signal ?? code));
  });
  if (status !== 0) throw new Error(`Client build ended with ${status}`);
}

const phase = (samples: readonly ServerSample[], name: string) =>
  median(samples.map(({ phases }) => phases[`ya-${name}`] ?? 0));
const kb = (bytes: number) => `${(bytes / 1024).toFixed(0)}`;
const ms = (value: number) => value.toFixed(value < 10 ? 1 : 0);
const pair = (full: string, trimmed: string) => `${full} → ${trimmed}`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      quick: { type: "boolean", default: false },
      "skip-browser": { type: "boolean", default: false },
      providers: { type: "string", default: CORPUS_PROVIDERS.join(",") },
      out: { type: "string" },
    },
  });
  const providers = CORPUS_PROVIDERS.filter((name) =>
    values.providers.split(",").includes(name),
  );
  if (providers.length === 0)
    throw new Error(`Choose from ${CORPUS_PROVIDERS.join(", ")}`);
  const profile = values.quick ? PROFILES.quick : PROFILES.recorded;
  const out = resolve(
    values.out ??
      join(
        repoRoot,
        ".artifacts/trimmed-detail",
        new Date().toISOString().replace(/[:.]/g, "-"),
      ),
  );
  if (existsSync(out)) throw new Error(`${out} exists; name a new directory`);
  const screenshots = join(out, "screenshots");
  mkdirSync(screenshots, { recursive: true });
  // realpath: project paths must match what the server resolves.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ya-trimmed-detail-")));
  const marker = join(root, "started");
  writeFileSync(marker, "");

  let server: YaServerProcess | undefined;
  // A signal can arrive while a server starts, before there is one to stop.
  let starting: Promise<YaServerProcess> | undefined;
  let browser: Browser | undefined;
  let cleaning: Promise<void> | undefined;
  const buildAbort = new AbortController();
  let clientBuild: Promise<void> = Promise.resolve();
  const cleanup = () =>
    (cleaning ??= (async () => {
      buildAbort.abort();
      await clientBuild.catch(() => {});
      await browser?.close().catch(() => {});
      server = (await starting?.catch(() => undefined)) ?? server;
      if (server) await disposeYaServerProcess(server);
      rmSync(root, { recursive: true, force: true });
    })());
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => {
      log(`stopping on ${signal}`);
      cleanup()
        .catch((error: unknown) => log(`cleanup failed: ${String(error)}`))
        .finally(() => process.exit(1));
    });

  const problems: string[] = [];
  const guard = guardedNode(root);
  const home = join(root, "home");
  const projectPath = join(home, "project");
  const paths = {
    tempDir: root,
    profileDir: home,
    dataDir: join(root, "ya-data"),
    claudeSessionsDir: join(home, "claude", "projects"),
    codexSessionsDir: join(home, "codex", "sessions"),
    geminiSessionsDir: join(home, ".gemini", "tmp"),
  };
  const report: Record<string, unknown> = {
    mode: values.quick ? "quick" : "recorded",
    revision: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim(),
    dirty: execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean),
    scale: profile.scale,
  };
  const markdown: string[] = [];
  let sessions: CorpusSession[] = [];
  const serverPids: number[] = [];
  try {
    const host = await startHostEvidence(false);
    for (const path of Object.values(paths))
      mkdirSync(path, { recursive: true });
    sessions = await writeTrimmedCorpus(
      {
        projectPath,
        claude: paths.claudeSessionsDir,
        codex: paths.codexSessionsDir,
        pi: join(home, "pi", "sessions"),
        antigravity: join(home, ".gemini", "antigravity-cli", "conversations"),
      },
      profile.scale,
      providers,
    );
    const install = new InstallService({ dataDir: paths.dataDir });
    await install.initialize();
    await install.recordSuccessfulProviders(providers);
    writeFileSync(
      join(paths.dataDir, "onboarding.json"),
      JSON.stringify({ complete: true }),
    );
    log("building the client and the measurement probe");
    const clientDist = join(root, "client-dist");
    // Checking needs no built client and times nothing, so it can overlap.
    if (!values["skip-browser"]) {
      // The first server starts on a placeholder; the browser meets a later one.
      mkdirSync(clientDist);
      writeFileSync(join(clientDist, "index.html"), "");
      clientBuild = buildClient(
        guard.executable,
        clientDist,
        buildAbort.signal,
      );
      clientBuild.catch(() => {});
    }
    const probeBuild = buildProbe();
    probeBuild.catch(() => {});
    starting = startYaServerProcess({
      label: "trimmed detail acceptance",
      standalone: {},
      profilePaths: paths,
      serverExecutable: guard.executable,
      ...(values["skip-browser"] ? {} : { clientDist }),
      // No provider executable is on this path, so none can be started.
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      },
      startupDeadline: Date.now() + 60_000,
    });
    server = await starting;
    serverPids.push(server.process.pid!);
    const projectId = toUrlProjectId(projectPath);
    const api = new DetailApi(server.baseUrl, projectId);
    browser = await chromium.launch({
      chromiumSandbox: true,
      // Playwright's own handlers exit before the server has been stopped.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    const context = await browser.newContext();
    // Client modules read localStorage, which needs a document with an origin.
    await context.route("**/*", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    const probe = await probeBuild;
    const probePage = async () => {
      const page = await context.newPage();
      page.on("pageerror", (error) =>
        problems.push(`measurement page: ${error.stack}`),
      );
      await page.goto("http://probe.invalid/");
      await page.addScriptTag({ content: probe });
      return page;
    };

    const warmups = sessions.filter(({ kind }) => kind === "warmup");
    const measured = sessions.filter(
      ({ kind }) => kind !== "warmup" && kind !== "live",
    );
    log(`checking ${measured.length} sessions`);
    const facts = await pooled(
      measured.map((session) => async () => {
        const checker = await probePage();
        const fact = await checkSession(api, checker, session);
        await checker.close();
        return fact;
      }),
      4,
    );
    for (const { session, problems: found } of facts)
      problems.push(
        ...found.map(
          (problem) => `${session.provider} ${session.kind}: ${problem}`,
        ),
      );
    await clientBuild;

    const page = await probePage();
    const cdp = await context.newCDPSession(page);
    const hostStart = await measuredHostSample(host.capacity);
    log(`sampling the server over ${profile.rounds} restarts`);
    const samples = new Map<string, ServerSample[]>();
    const hydration = new Map<string, { newest: number[]; oldest: number[] }>();
    for (let round = 0; round < profile.rounds; round += 1) {
      starting = restartYaServerProcess(server);
      server = await starting;
      serverPids.push(server.process.pid!);
      log(`restart ${round + 1}`);
      for (const mode of ["full", "trimmed"] as const)
        for (const session of warmups) await api.window(session, mode);
      const taken = await sampleServer(api, facts, round, profile.warm);
      for (const [id, more] of taken.samples)
        samples.set(id, [...(samples.get(id) ?? []), ...more]);
      for (const [id, more] of taken.hydration) {
        const known = hydration.get(id) ?? { newest: [], oldest: [] };
        known.newest.push(...more.newest);
        known.oldest.push(...more.oldest);
        hydration.set(id, known);
      }
    }

    log("sampling the client");
    const rows = [];
    for (const fact of facts) {
      const { session } = fact;
      const taken = samples.get(session.id)!;
      const of = (mode: Mode, cold: boolean) =>
        taken.filter((sample) => sample.mode === mode && sample.cold === cold);
      const summarize = async (mode: Mode) => ({
        bytes: byteCounts(fact.bodies[mode]),
        ...Object.fromEntries(
          (["cold", "warm"] as const).map((state) => {
            const chosen = of(mode, state === "cold");
            return [
              state,
              {
                samples: chosen.length,
                read: phase(chosen, "read"),
                trim: phase(chosen, "trim"),
                augment: phase(chosen, "augment"),
                total: phase(chosen, "total"),
                wall: median(chosen.map(({ wallMs }) => wallMs)),
              },
            ];
          }),
        ),
        client: await sampleClient(
          page,
          cdp,
          fact.bodies[mode],
          session.provider,
          profile.clientRepetitions,
        ),
      });
      const { newest, oldest } = hydration.get(session.id)!;
      rows.push({
        provider: session.provider,
        kind: session.kind,
        windowMessages: fact.windowMessages,
        loadedMessages: fact.loadedMessages,
        pages: fact.pages,
        thoughtsCut: fact.thoughtsCut,
        outputsTrimmed: fact.outputsTrimmed,
        full: await summarize("full"),
        trimmed: await summarize("trimmed"),
        hydration: {
          newestTurnMessages: fact.newestTurn.length,
          newestTurnMs: median(newest),
          oldestPageMessages: fact.oldestPage.length,
          oldestPageMs: oldest.length ? median(oldest) : null,
        },
      });
    }
    await context.close();
    report.sessions = rows;
    markdown.push(...tables(rows as unknown as ResultRow[]));

    if (!values["skip-browser"]) {
      const activeServer = server;
      const run: BrowserRun = {
        browser,
        baseUrl: activeServer.baseUrl,
        sessionUrl: (session) =>
          `${activeServer.baseUrl}/projects/${projectId}/sessions/${session.id}`,
        screenshots,
        shots: [],
      };
      log("reading every session in the browser");
      const visit = (
        { session, newestTurnMessages, windowMessages }: SessionFacts,
        viewport: ViewportName,
        mode: ClientMode,
      ) =>
        visitSession(
          run,
          session,
          { newestTurn: newestTurnMessages, window: windowMessages },
          viewport,
          mode,
          session.provider === providers[0] && session.kind === "features",
        );
      // The longest visits first, so that none is left running alone at the end.
      const order = [...facts].sort(
        (a, b) => b.newestTurnMessages - a.newestTurnMessages,
      );
      const jobs = order.flatMap((fact) =>
        profile.viewports.flatMap((viewport) =>
          (["off", "on"] as const).map(
            (mode) => () => visit(fact, viewport, mode),
          ),
        ),
      );
      jobs.push(
        ...facts
          .filter(({ session }) => session.kind === "features")
          .map((fact) => () => visit(fact, "desktop", "unsupported")),
      );
      const visits = await pooled(jobs, 8);
      report.visits = visits.map(({ session, text: _text, ...visit }) => ({
        provider: session.provider,
        kind: session.kind,
        ...visit,
      }));
      const typing: TypingRun[] = [];
      log("typing while bodies and live rows arrive");
      const typeInto = async (session: CorpusSession) => {
        for (const mode of ["off", "on"] as const) {
          const result = await typeWhileLive(run, session, mode);
          typing.push(result.typing);
          problems.push(
            ...result.visit.complaints.map(
              (complaint) => `${session.provider} live ${mode}: ${complaint}`,
            ),
          );
          // What a live session became must be what a new page would load.
          const difference = textDifference(
            await readFresh(run, session),
            result.visit.text.live ?? "",
          );
          if (difference)
            problems.push(
              `${session.provider} live ${mode}, against a new page: ${difference}`,
            );
        }
      };
      await pooled(
        sessions
          .filter(({ kind }) => kind === "live")
          .map((session) => () => typeInto(session)),
        profile.typists,
      );
      for (const visit of visits) {
        const label = `${visit.session.provider} ${visit.session.kind} ${visit.viewport} ${visit.mode}`;
        const off = visits.find(
          (other) =>
            other.mode === "off" &&
            other.session === visit.session &&
            other.viewport === visit.viewport,
        )!;
        problems.push(
          ...compareVisits(off, visit).map((problem) => `${label}: ${problem}`),
        );
      }
      const count = (mode: ClientMode) => {
        const chosen = visits.filter((visit) => visit.mode === mode);
        const sum = (key: "viewRequests" | "detailRequests" | "hydrations") =>
          chosen.reduce((total, visit) => total + visit[key], 0);
        return {
          visits: chosen.length,
          comparedTexts: chosen.reduce(
            (total, visit) => total + Object.keys(visit.text).length,
            0,
          ),
          detailRequests: sum("detailRequests"),
          viewRequests: sum("viewRequests"),
          hydrations: sum("hydrations"),
        };
      };
      const requests = {
        off: count("off"),
        on: count("on"),
        unsupported: count("unsupported"),
      };
      report.browser = {
        version: browser.version(),
        viewports: profile.viewports.map((name) => VIEWPORTS[name]),
        requests,
        typing,
      };
      markdown.push(
        "| Client setting | Sessions opened | Texts compared | Detail requests | with `view=` | Hydrations |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        ...Object.entries(requests).map(
          ([mode, row]) =>
            `| ${mode} | ${row.visits} | ${row.comparedTexts} | ${row.detailRequests} | ${row.viewRequests} | ${row.hydrations} |`,
        ),
        "",
        "| Typing, live rows arriving | Setting | Keys | Median ms | Max ms | Over 100 ms |",
        "| --- | --- | ---: | ---: | ---: | ---: |",
        ...typing.map(
          (row) =>
            `| ${row.provider} | ${row.mode} | ${row.keys} | ${ms(row.medianMs)} | ${ms(row.maxMs)} | ${row.over100Ms} |`,
        ),
        "",
      );
      const [shots, preview] = [run.shots, join(out, "preview")];
      if (shots.length)
        emitCapturePreview(
          await writeCapturePreview({
            input: "pnpm perf:trimmed-detail",
            out: preview,
            screenshots: shots,
          }),
        );
    }
    const hostEvidence = await hostWindow(host, hostStart);
    report.host = {
      capacity: host.capacity,
      eligibility: host.eligibility,
      window: hostEvidence.summary,
    };
    // After the measurements: this lists the developer's directories itself.
    const changed = changedFiles(marker, [
      basename(root),
      ...sessions.map(({ id }) => id),
    ]);
    report.isolation = {
      guardEnforced: guard.enforced,
      port: server.port,
      serverProcesses: serverPids.length,
      changed,
    };
    problems.push(
      ...changed.naming.map(
        (path) => `this run changed a private file: ${path}`,
      ),
    );
  } catch (error) {
    problems.push(`did not finish: ${(error as Error).stack}`);
  } finally {
    await cleanup();
  }
  const survivors = [
    ...processesUsing(root),
    ...serverPids.filter(isRunning).map((pid) => `server ${pid}`),
  ];
  problems.push(...survivors.map((line) => `still running: ${line}`));
  report.problems = problems;
  report.seconds = Math.round((Date.now() - started) / 1000);
  writeFileSync(
    join(out, "results.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  const isolation = report.isolation as
    | { guardEnforced: boolean; port: number; changed: { changed: number } }
    | undefined;
  markdown.push(
    isolation
      ? `Isolation: port ${isolation.port}, kernel guard ${isolation.guardEnforced ? "on" : "unavailable"}; ${isolation.changed.changed} files changed in private directories meanwhile, none of them this run's; ${survivors.length} processes left.`
      : "Isolation: not checked.",
    "",
    problems.length
      ? `**${problems.length} problems**\n\n${problems.map((problem) => `- ${problem}`).join("\n")}`
      : "No problems found.",
    "",
  );
  writeFileSync(join(out, "summary.md"), markdown.join("\n"));
  console.error(markdown.join("\n"));
  log(`results in ${out}`);
  process.exitCode = problems.length ? 1 : 0;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Phases = Record<
  "samples" | "read" | "trim" | "augment" | "total" | "wall",
  number
>;
interface ModeResult {
  bytes: { raw: number; gzip: number };
  cold: Phases;
  warm: Phases;
  client: Awaited<ReturnType<typeof sampleClient>>;
}
interface ResultRow {
  provider: string;
  kind: string;
  windowMessages: number;
  loadedMessages: number;
  pages: number;
  full: ModeResult;
  trimmed: ModeResult;
  hydration: {
    newestTurnMessages: number;
    newestTurnMs: number;
    oldestPageMessages: number;
    oldestPageMs: number | null;
  };
}

/** Each cell reads complete → trimmed. */
function tables(rows: readonly ResultRow[]): string[] {
  const both = (row: ResultRow, read: (result: ModeResult) => string) =>
    pair(read(row.full), read(row.trimmed));
  const name = (row: ResultRow) => `| ${row.provider} ${row.kind} `;
  const state = (key: "cold" | "warm") => [
    `| Server ms, ${key} | Read | Trim | Augment | Total | Wall |`,
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (row) =>
        `${name(row)}| ${both(row, (r) => ms(r[key].read))} | ${ms(row.trimmed[key].trim)} | ${both(row, (r) => ms(r[key].augment))} | ${both(row, (r) => ms(r[key].total))} | ${both(row, (r) => ms(r[key].wall))} |`,
    ),
    "",
  ];
  return [
    "| First window | Messages | Raw KB | Gzip KB | Gzip saved |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (row) =>
        `${name(row)}| ${row.windowMessages} | ${both(row, (r) => kb(r.bytes.raw))} | ${both(row, (r) => kb(r.bytes.gzip))} | ${(100 * (1 - row.trimmed.bytes.gzip / row.full.bytes.gzip)).toFixed(0)}% |`,
    ),
    "",
    ...state("cold"),
    ...state("warm"),
    "| Client | Parse ms | Compile ms | Project ms | Heap, messages KB | Heap with rows KB |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (row) =>
        `${name(row)}| ${both(row, (r) => ms(r.client.parseMs))} | ${both(row, (r) => ms(r.client.compileMs))} | ${both(row, (r) => ms(r.client.projectMs))} | ${both(row, (r) => kb(r.client.messageHeap))} | ${both(row, (r) => kb(r.client.compiledHeap))} |`,
    ),
    "",
    "| Hydration | Newest turn: messages | ms | Pages loaded | Oldest page: messages | ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      ({ hydration, ...row }) =>
        `| ${row.provider} ${row.kind} | ${hydration.newestTurnMessages} | ${ms(hydration.newestTurnMs)} | ${row.pages} | ${hydration.oldestPageMs === null ? "–" : hydration.oldestPageMessages} | ${hydration.oldestPageMs === null ? "–" : ms(hydration.oldestPageMs)} |`,
    ),
    "",
  ];
}

await main();
