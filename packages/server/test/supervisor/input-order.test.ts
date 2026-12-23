import { expect, it } from "vitest";
import type { SDKMessage } from "../../src/sdk/types.js";
import { InputOrder } from "../../src/supervisor/input-order.js";

const echo = (uuid: string): SDKMessage => ({
  type: "user",
  uuid,
  message: { role: "user", content: uuid },
});

it("retires an input's place and its retained echo together", () => {
  const order = new InputOrder(() => true);
  const pending = Array.from({ length: 300 }, (_, i) => `pending-${i}`);
  const taken = Array.from({ length: 400 }, (_, i) => `taken-${i}`);
  for (const id of [...pending, ...taken]) {
    order.steerSent(id);
    order.retain(id, echo(id));
    if (id.startsWith("taken")) order.taken([id], 1);
  }
  // Every pending steer keeps both; the oldest taken ones lost both.
  for (const id of pending) {
    expect(order.placement(id)?.waiting).toBe(true);
    expect(order.steerEchoes.has(id)).toBe(true);
  }
  expect(order.steerEchoes.size).toBe(512);
  for (const id of taken)
    expect(order.steerEchoes.has(id)).toBe(order.placement(id) !== undefined);
  expect(order.placement("taken-0")).toBeUndefined();
  expect(order.placement("taken-399")).toBeDefined();
});

it("bounds pending steers too, returning evicted waiting IDs, and bounds echoes of a provider that never reports", () => {
  for (const reports of [true, false]) {
    const order = new InputOrder(() => reports);
    const evicted: string[] = [];
    for (let i = 0; i < 600; i++) {
      evicted.push(...order.steerSent(`s${i}`));
      evicted.push(...order.retain(`s${i}`, echo(`s${i}`)));
    }
    expect(order.steerEchoes.size).toBe(512);
    expect(order.steerEchoes.has("s0")).toBe(false);
    expect(order.placement("s0")).toBeUndefined();
    expect(order.placement("s599")?.waiting).toBe(reports ? true : undefined);
    expect(evicted.length).toBe(reports ? 88 : 0);
    if (reports) expect(evicted[0]).toBe("s0");
  }
});
