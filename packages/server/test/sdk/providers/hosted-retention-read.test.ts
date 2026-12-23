import { expect, it, vi } from "vitest";
import { HostedNativeOwnerSync } from "../../../src/sdk/providers/hosted-native-owner.js";

it("passes a Codex retention read to the worker only while it retains", async () => {
  const rpc = vi.fn(async () => undefined);
  const owner = new HostedNativeOwnerSync(
    { cwd: "/tmp" },
    rpc,
    () => {},
    () => false,
  );
  const idle = { retained: false, reasons: [] };
  const held = { retained: true, reasons: ["codex-running-subagents:1"] };
  expect(owner.readRetention("while-retained", idle)).toBe(idle);
  expect(rpc).not.toHaveBeenCalled();
  // Concurrent reads share one request.
  expect(owner.readRetention("while-retained", held)).toBe(held);
  owner.readRetention("while-retained", held);
  expect(rpc.mock.calls).toEqual([["readProviderRetention"]]);
});
