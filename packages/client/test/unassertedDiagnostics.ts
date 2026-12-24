import { AsyncLocalStorage } from "node:async_hooks";
import { format } from "node:util";
import { aroundAll, aroundEach, type MockInstance, vi } from "vitest";

/**
 * Fails a client unit test that emits a React or jsdom diagnostic nobody
 * asserted. Console output is still forwarded unchanged. A test that
 * deliberately produces a diagnostic spies on the console method with
 * `vi.spyOn` and asserts the spy after the emission; a spy that only silences
 * it does not count. Assigning `console.error` directly bypasses this gate.
 * See docs/development/code-quality.md#zero-warning-commits.
 */

const GATED_METHODS = ["error", "warn"] as const;
type GatedMethod = (typeof GATED_METHODS)[number];
type ConsoleMethod = (...args: unknown[]) => void;
type ConsoleSpy = MockInstance<ConsoleMethod> & ConsoleMethod;

/** React's own call sites, whatever they say; its wording changes. */
const REACT_FRAME =
  /\/node_modules\/(?:react|react-dom|react-reconciler|scheduler)\//;
const ORIGINALS = Symbol.for("yep-anywhere.unassertedDiagnostics.originals");

type TestRun = { name: string };
type Emission = {
  text: string;
  /** The test still running when it was emitted, if any. */
  run: TestRun | null;
  /** Where it came from when no running test owns it. */
  origin: string;
  asserted: boolean;
};
type Originals = {
  console: Record<GatedMethod, ConsoleMethod>;
  spyOn: typeof vi.spyOn;
};
type JsdomHandle = {
  virtualConsole: {
    on(event: "jsdomError", listener: (error: Error) => void): void;
  };
};

/** Whether the function that called `callee` is React's. */
function calledByReact(callee: (...args: never[]) => unknown): boolean {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, callee);
  const caller = holder.stack?.split("\n").find((line) => /^\s*at /.test(line));
  return REACT_FRAME.test(caller?.replaceAll("\\", "/") ?? "");
}

export function installUnassertedDiagnosticsGate(): void {
  // Follows a test's own asynchronous work, so concurrent tests and a timer
  // that outlives its test are each attributed to the test that started them.
  const currentRun = new AsyncLocalStorage<TestRun>();
  const running = new Set<TestRun>();
  let lastTest: string | null = null;
  let emissions: Emission[] = [];

  const record = (text: string): Emission => {
    let run = currentRun.getStore();
    if (!run && running.size === 1) [run] = running;
    const emission: Emission = {
      text: text.split("\n", 1)[0] ?? "",
      run: run && running.has(run) ? run : null,
      origin: run
        ? `after ${run.name}`
        : lastTest === null
          ? "file setup"
          : `outside a test, after ${lastTest}`,
      asserted: false,
    };
    emissions.push(emission);
    return emission;
  };

  // The setup file runs once per test file; should a worker reuse its globals,
  // the symbol keeps the wrappers from stacking.
  const target = console as Console & { [ORIGINALS]?: Originals };
  target[ORIGINALS] ??= {
    console: { error: console.error, warn: console.warn },
    spyOn: vi.spyOn,
  };
  const originals = target[ORIGINALS];

  let insideSpy = false;
  for (const method of GATED_METHODS) {
    const original = originals.console[method];
    target[method] = function gated(this: Console, ...args: unknown[]) {
      if (!insideSpy && calledByReact(gated)) record(format(...args));
      return original.apply(this, args);
    };
  }

  // A spy replaces the wrapper above, so watch the spy as well: reading its
  // `mock` state, as every assertion does, asserts what it had received.
  const watched = new WeakSet<object>();
  const watch = (spy: ConsoleSpy): ConsoleSpy => {
    let received: Emission[] = [];
    const proxy: ConsoleSpy = new Proxy(spy, {
      apply: function apply(_target, thisArg, args: unknown[]) {
        if (calledByReact(apply)) received.push(record(format(...args)));
        const nested = insideSpy;
        insideSpy = true;
        try {
          return Reflect.apply(spy, thisArg, args);
        } finally {
          insideSpy = nested;
        }
      },
      get(_target, key) {
        const value: unknown = Reflect.get(spy, key);
        if (key === "mock") {
          for (const emission of received) emission.asserted = true;
          received = [];
        }
        if (typeof value !== "function" || !/^(?:mock|with)/.test(String(key)))
          return value;
        // mockImplementation() and its siblings return the spy for chaining.
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, spy, args);
          return result === spy ? proxy : result;
        };
      },
    });
    watched.add(proxy);
    return proxy;
  };
  const spyOn = originals.spyOn as (
    object: object,
    key: PropertyKey,
    ...accessor: unknown[]
  ) => ConsoleSpy;
  vi.spyOn = ((object: object, key: PropertyKey, ...accessor: unknown[]) => {
    const spy = spyOn(object, key, ...accessor);
    const method = GATED_METHODS.find((name) => name === key);
    if (object !== console || !method || watched.has(spy)) return spy;
    const proxy = watch(spy);
    target[method] = proxy;
    return proxy;
  }) as typeof vi.spyOn;

  // jsdom's default virtual console writes to the worker's original console,
  // bypassing Vitest's per-test console and therefore the wrappers above.
  const dom =
    typeof window === "undefined"
      ? undefined
      : (window as Window & { jsdom?: JsdomHandle }).jsdom;
  dom?.virtualConsole.on("jsdomError", (error) => {
    if (error.message.startsWith("Not implemented:")) record(error.message);
  });

  const failOnUnasserted = (run: TestRun | null) => {
    const judged = emissions.filter((emission) => emission.run === run);
    emissions = emissions.filter((emission) => emission.run !== run);
    const unasserted = judged.filter(({ asserted }) => !asserted);
    if (unasserted.length === 0) return;
    const lines = unasserted.map(({ origin, text }) =>
      run ? `  ${text}` : `  (${origin}) ${text}`,
    );
    throw new Error(
      `${run ? `${run.name}: ` : ""}unasserted diagnostic:\n${lines.join("\n")}\n` +
        "Join the update through React's test boundary (await the async work, or act() around the call that triggers it), or spy on the console method with vi.spyOn and assert a deliberate diagnostic.",
    );
  };

  // The around hooks also enclose cleanups returned from beforeEach and
  // beforeAll, which run after every afterEach and afterAll.
  aroundEach(async (runTest, { task }) => {
    const run = { name: task.fullTestName ?? task.name };
    running.add(run);
    try {
      await currentRun.run(run, runTest);
    } finally {
      running.delete(run);
      lastTest = run.name;
    }
    failOnUnasserted(run);
  });

  // Captured before any test can install fake timers.
  const realSetTimeout = globalThis.setTimeout;

  aroundAll(async (runSuite) => {
    await runSuite();
    // jsdom queues link navigation on a zero-delay timer; let one from the
    // file's last test report before judging what no test owned.
    await new Promise((resolve) => realSetTimeout(resolve, 0));
    failOnUnasserted(null);
  });
}
