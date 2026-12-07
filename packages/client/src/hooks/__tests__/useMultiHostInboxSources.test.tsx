// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { makeHostState } from "../../lib/__tests__/multiHostWorkspaceFixtures";
import type { MultiHostWorkspaceHostState } from "../../lib/multiHostWorkspace";
import { resetSourceRuntimeRegistryForTests } from "../../lib/sourceRuntime";
import { useRetainedMultiHostDraftDecorations } from "../useMultiHostInboxSources";

afterEach(() => {
  cleanup();
  resetSourceRuntimeRegistryForTests();
});

function spyRetention(host: MultiHostWorkspaceHostState) {
  const release = vi.fn();
  const retain = vi
    .spyOn(host.runtime!.summary, "retainDraftDecorations")
    .mockReturnValue(release);
  return { retain, release };
}

it("retains drafts per runtime, leaving surviving hosts untouched", () => {
  const alpha = makeHostState("alpha");
  const beta = makeHostState("beta");
  const a = spyRetention(alpha);
  const b = spyRetention(beta);
  const { rerender, unmount } = renderHook(
    ({ hosts }) => useRetainedMultiHostDraftDecorations(hosts),
    { initialProps: { hosts: [alpha, beta] } },
  );
  expect(a.retain).toHaveBeenCalledTimes(1);
  expect(b.retain).toHaveBeenCalledTimes(1);

  // Beta goes offline: only its retention ends.
  rerender({ hosts: [alpha, { ...beta, status: "offline" as const }] });
  expect(b.release).toHaveBeenCalledTimes(1);
  expect(a.release).not.toHaveBeenCalled();
  expect(a.retain).toHaveBeenCalledTimes(1);

  // Beta returns: only it is retained again.
  rerender({ hosts: [alpha, beta] });
  expect(b.retain).toHaveBeenCalledTimes(2);
  expect(a.retain).toHaveBeenCalledTimes(1);

  unmount();
  expect(a.release).toHaveBeenCalledTimes(1);
  expect(b.release).toHaveBeenCalledTimes(2);
});
