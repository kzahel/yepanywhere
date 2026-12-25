import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { I18nProvider } from "../../i18n";
import { useSessionChildrenState } from "../SessionChildrenOutline";
import type { SidebarNestableSession } from "../sidebarCreatedSessionNesting";

afterEach(cleanup);

it("opens a closed folder each time a session in it is visited", () => {
  const worker: SidebarNestableSession = {
    id: "worker",
    projectId: "p",
    projectName: "p",
    title: "Worker",
    updatedAt: "2026-12-25T00:00:00.000Z",
    ownership: { owner: "none" },
    provider: "claude",
  };
  const { result, rerender } = renderHook(
    ({ active }: { active?: string }) =>
      useSessionChildrenState({
        visibleTitle: "Boss",
        providerChildren: [],
        createdChildren: [worker],
        activeNestedSessionId: active,
        folder: { open: false, onOpenChange: () => {} },
      }),
    { initialProps: { active: "worker" }, wrapper: I18nProvider },
  );
  expect(result.current.expanded).toBe(true);
  act(() => result.current.toggleExpanded());
  expect(result.current.expanded).toBe(false);
  rerender({ active: undefined as never });
  expect(result.current.expanded).toBe(false);
  rerender({ active: "worker" });
  expect(result.current.expanded).toBe(true);
});
