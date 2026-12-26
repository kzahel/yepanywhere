/**
 * Real sequential typing while the open transcript grows, measured inside the
 * page as `topics/ui-testing.md` asks: focused once, then key after key.
 */
import { round, summarize } from "./core.mjs";
import { appendTurns, markerRows } from "./layer2-browser-page.mjs";
import { wait } from "./process-fixture.mjs";
import { throwFailures } from "./runtime-cleanup.mjs";

const TYPED =
  "every key stays exactly where it was typed while turns from another process keep arriving in this transcript";
const KEY_PAUSE_MS = 60;
/** How often the open transcript gains a turn while someone types. */
const TURN_EVERY_MS = 350;
const STALL_MS = 400;

/**
 * Runs in the page before any key: from here on every key and every turn that
 * reaches the document is timed there, with nothing asked of the page between
 * keys. A key's clock starts when the browser received it, so a stalled main
 * thread counts against it.
 */
function recordTyping(element, updatePattern) {
  const update = new RegExp(updatePattern, "g");
  const record = { keys: [], values: [], updates: {} };
  const onKey = (event) => {
    const sample = { at: event.timeStamp, ms: null, sameInput: false };
    record.keys.push(sample);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        sample.ms = performance.now() - event.timeStamp;
        sample.sameInput =
          event.target === element &&
          element.isConnected &&
          document.activeElement === element;
      }),
    );
  };
  const onInput = () => record.values.push(element.value);
  const observer = new MutationObserver((mutations) => {
    for (const { addedNodes } of mutations)
      for (const node of addedNodes)
        for (const marker of node.textContent.match(update) ?? [])
          record.updates[marker] ??= performance.now();
  });
  document.addEventListener("keydown", onKey, true);
  element.addEventListener("input", onInput);
  observer.observe(document.body, { childList: true, subtree: true });
  element.finishTyping = () => {
    document.removeEventListener("keydown", onKey, true);
    element.removeEventListener("input", onInput);
    observer.disconnect();
    return { ...record, finalValue: element.value };
  };
}

const finishTyping = async (editor) => {
  // The last key's second frame.
  await wait(200);
  return editor.evaluate((element) => element.finishTyping());
};

/** Whether the recorder would notice: block the page, and type meanwhile. */
async function measureControlledStall(page, editor) {
  await editor.evaluate(recordTyping, "never");
  await editor.evaluate((_, stallMs) => {
    setTimeout(() => {
      const end = performance.now() + stallMs;
      while (performance.now() < end);
    }, 50);
  }, STALL_MS);
  await wait(100);
  await page.keyboard.type("x");
  const { keys } = await finishTyping(editor);
  return { stallMs: STALL_MS, keyMs: round(keys[0]?.ms ?? 0, 1) };
}

/**
 * Run `operation` while `update(n)` is called again and again. An update that
 * fails ends the updates, not the operation, and is thrown once that is over:
 * its rejection is handled from the start, so it cannot end the process.
 */
export async function duringUpdates(update, operation) {
  const failures = [];
  const failed = (error) => {
    failures.push(error);
  };
  let running = true;
  const updates = (async () => {
    for (let n = 0; running; n += 1) await update(n);
  })().catch(failed);
  await operation().catch(failed);
  running = false;
  await updates;
  throwFailures(failures);
}

/** Type one key at a time while the open transcript keeps growing. */
export async function typeDuringUpdates(run, page, session) {
  const timeout = run.profile.ceilings.requestMs;
  const input = page.locator("textarea[data-composer-input]:visible");
  await input.click({ timeout });
  const editor = await input.elementHandle();
  await editor.evaluate(recordTyping, `${session.key}-typing\\d+(?= arrived)`);
  const markers = [];
  await duringUpdates(
    async (n) => {
      const marker = `${session.key}-typing${n}`;
      markers.push(marker);
      await appendTurns(run, session, [marker]);
      await wait(TURN_EVERY_MS);
    },
    // The field was focused once; nothing here waits for the page to answer.
    () => page.keyboard.type(TYPED, { delay: KEY_PAUSE_MS }),
  );
  await markerRows(page, markers.at(-1)).first().waitFor({ timeout });
  const {
    finalValue,
    keys,
    updates: seen,
    values,
  } = await finishTyping(editor);
  const violations = [];
  if (keys.length !== TYPED.length)
    violations.push(`${keys.length} keys arrived, not ${TYPED.length}`);
  for (const [index, { sameInput }] of keys.entries())
    if (!sameInput)
      violations.push(`key ${index}: the input was replaced or lost focus`);
  for (let index = 0; index < TYPED.length; index += 1)
    if (values[index] !== TYPED.slice(0, index + 1))
      violations.push(`key ${index}: the field held other text`);
  const [first, last] = [keys[0]?.at, keys.at(-1)?.at];
  const deliveries = await Promise.all(
    markers.map((marker) => markerRows(page, marker).count()),
  );
  const samples = keys.map(({ ms }) => ms);
  const controlledStall = await measureControlledStall(page, editor);
  await editor.dispose();
  return {
    keys: keys.length,
    violations,
    finalValueKept: finalValue === TYPED,
    updates: markers.length,
    updatesRenderedWhileTyping: Object.values(seen).filter(
      (at) => at > first && at < last,
    ).length,
    // Each must have been on the page at some time, and none twice at once.
    missedOrRepeatedUpdates: markers.filter(
      (marker, index) => seen[marker] === undefined || deliveries[index] > 1,
    ),
    controlledStall,
    latency: {
      ...summarize(samples),
      over100Ms: samples.filter((ms) => ms >= 100).length,
    },
  };
}
