import { readFile } from "node:fs/promises";
import { PiSessionEntrySchema } from "@yep-anywhere/shared/pi-schema";
import { afterEach, expect, it, vi } from "vitest";
import { normalizeSession } from "../../src/sessions/normalization.js";
import { readOwnedFile } from "./actions.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

it.skipIf(!providers.includes("pi"))(
  "delivers a gentle Pi steer after a real tool in the same native turn",
  async () => {
    const onNativeInputConsumed = vi.fn();
    const f = await nativeFixture("pi", "gentle", {
      launch: { onNativeInputConsumed },
    });
    fixture = f;
    const correction = "PI_STEER_CORRECTION";
    const uuid = "44444444-4444-4444-8444-444444444444";
    const original = await f.model.next();
    expect(f.proc.state.type).toBe("in-turn");
    expect(
      f.proc.queueMessage({
        text: correction,
        uuid,
        metadata: { deliveryIntent: "steer", apiSubmissionId: uuid },
      }).success,
    ).toBe(true);
    expect(await f.steerAccepted).toBe(true);
    expect(
      onNativeInputConsumed.mock.calls.filter(([, id]) => id === uuid),
    ).toEqual([[f.nativeId(), uuid]]);
    expect(f.proc.hasConsumedApiInput(uuid)).toBe(true);
    expect(f.session.queue.depth).toBe(0);
    expect(f.model.requests).toHaveLength(1);

    readOwnedFile("pi", f.project, original);
    const afterTool = await f.model.next();
    expect(JSON.stringify(afterTool.body)).toContain("OWNED_TOOL_CONTENT");
    expect(
      JSON.stringify(afterTool.body).match(/PI_STEER_CORRECTION/g),
    ).toHaveLength(1);
    expect(f.proc.state.type).toBe("in-turn");
    expect(f.events.filter((event) => event.type === "result")).toHaveLength(0);

    afterTool.finish("PI_STEER_DONE");
    await f.output("PI_STEER_DONE");
    await f.idle();
    await expect(f.session.steer!({ text: "idle steer" })).resolves.toBe(false);
    expect(
      f.events.filter((event) => event.type === "user" && event.uuid === uuid),
    ).toHaveLength(1);
    expect(f.events.filter((event) => event.type === "result")).toHaveLength(1);
    expect(f.model.requests).toHaveLength(2);
    await f.stop();

    const history = await f.history(); // Uses PiSessionReader for this fixture.
    expect(history).not.toBeNull();
    const userRows = normalizeSession(history!).messages.filter(
      (row) => row.type === "user" && JSON.stringify(row).includes(correction),
    );
    expect(userRows).toHaveLength(1);
    const { filePath } = await f.source();
    // Use the same per-entry schema as scripts/validate-jsonl.ts.
    const entries = (await readFile(filePath, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => PiSessionEntrySchema.parse(JSON.parse(line)));
    const nativeUserRows = entries.filter(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "user" &&
        JSON.stringify(entry.message.content).includes(correction),
    );
    expect(nativeUserRows).toHaveLength(1);
    expect(f.model.failures).toEqual([]);
    expect(f.errors).toEqual([]);
    expect(f.diagnostics).toEqual([]);
  },
);

it.skipIf(!providers.includes("pi"))(
  "preserves an accepted Pi steer across a graceful interrupt",
  async () => {
    const f = await nativeFixture("pi", "gentle");
    fixture = f;
    const original = await f.model.next();
    expect(
      f.proc.queueMessage({
        text: "PI_STEER_BEFORE_ABORT",
        metadata: { deliveryIntent: "steer" },
      }).success,
    ).toBe(true);
    expect(await f.steerAccepted).toBe(true);
    expect(await f.proc.interrupt()).toBe(true);
    await original.cancelled;
    await f.idle();

    expect(
      f.proc.queueMessage({ text: "PI_CONTINUE_AFTER_ABORT" }).success,
    ).toBe(true);
    const resumed = await f.model.next();
    const body = JSON.stringify(resumed.body);
    expect(body).toContain("PI_CONTINUE_AFTER_ABORT");
    expect(body.match(/PI_STEER_BEFORE_ABORT/g)).toHaveLength(1);
    expect(body.indexOf("PI_STEER_BEFORE_ABORT")).toBeLessThan(
      body.indexOf("PI_CONTINUE_AFTER_ABORT"),
    );
    resumed.finish("PI_INTERRUPT_DONE");
    await f.output("PI_INTERRUPT_DONE");
    await f.idle();
    expect(f.model.failures).toEqual([]);
    expect(f.errors).toEqual([]);
    expect(f.diagnostics).toEqual([]);
  },
);
