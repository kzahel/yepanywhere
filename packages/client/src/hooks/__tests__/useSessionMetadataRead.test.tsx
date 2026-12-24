// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  asClientSummarySourceKey,
  resetClientSummaryStoreForTests,
  setCurrentClientSummarySourceKey,
} from "../../lib/clientSummaryStore";
import { getSourceRuntimeRegistry } from "../../lib/sourceRuntime";
import { FakeSourceTransport } from "../../lib/transport";
import { useSessionMetadataRead } from "../useSessionMetadataRead";

const hostA = asClientSummarySourceKey("host:metadata-a");
const hostB = asClientSummarySourceKey("host:metadata-b");

function register(sourceKey: typeof hostA, title: string) {
  const fetch = vi.fn(async () => ({ session: { title } }) as never);
  getSourceRuntimeRegistry().registerSourceTransport(sourceKey, {
    kind: "custom",
    createTransport: () => new FakeSourceTransport({ fetch }),
  });
  return fetch;
}

beforeEach(resetClientSummaryStoreForTests);
afterEach(() => {
  getSourceRuntimeRegistry().disposeSource(hostA);
  getSourceRuntimeRegistry().disposeSource(hostB);
  resetClientSummaryStoreForTests();
});

it("asks the session's own source after another one is selected", async () => {
  const fetchA = register(hostA, "on host A");
  const fetchB = register(hostB, "on host B");
  setCurrentClientSummarySourceKey(hostA);
  const { result } = renderHook(() =>
    useSessionMetadataRead("proj-1", "sess-1"),
  );
  const readOnHostA = result.current;

  // A handler of the view that showed host A runs just after the switch.
  act(() => setCurrentClientSummarySourceKey(hostB));
  await expect(readOnHostA()).resolves.toMatchObject({
    session: { title: "on host A" },
  });
  expect(fetchB).not.toHaveBeenCalled();

  await expect(result.current()).resolves.toMatchObject({
    session: { title: "on host B" },
  });
  expect(fetchA).toHaveBeenCalledTimes(1);
});
