import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { usePublicMarkdownCopy } from "../usePublicMarkdownCopy";

const project = { id: toUrlProjectId("/data/draft"), path: "/data/draft" };
const mocks = vi.hoisted(() => ({
  runtime: {} as Record<string, unknown>,
  write: vi.fn(async (_text: string) => true),
}));
vi.mock("../../contexts/SourceRuntimeContext", () => ({
  useCurrentSourceRuntime: () => mocks.runtime,
}));
vi.mock("../../contexts/PublicShareContext", () => ({
  usePublicShareContext: () => null,
}));
vi.mock("../../contexts/ToastContext", () => ({
  useOptionalToastContext: () => null,
}));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../../lib/clipboard", () => ({ writeClipboardText: mocks.write }));
vi.mock("../useVersion", () => ({
  useRetainedVersionInfo: () => ({
    capabilities: ["project-service", "file-owner-project"],
  }),
}));

const fetched: string[] = [];
mocks.runtime = {
  sourceKey: "local",
  transport: {
    fetch: async (url: string) => {
      fetched.push(url);
      return url.includes("/file-owner?")
        ? {
            owner: {
              projectId: project.id,
              projectPath: project.path,
              relativePath: "notes/x.md",
            },
          }
        : {
            fileLinks: {
              baseUrl: "https://draft.example/?ya_access=t",
              pathTemplate: "/{path}",
            },
          };
    },
  },
  summary: {
    getSnapshot: () => ({
      projects: { entities: new Map([[project.id, project]]) },
    }),
  },
};
afterEach(cleanup);

it("links a selected path written through a symlinked project root", async () => {
  const markdown = "See ~/draft/notes/x.md";
  const snapshot = {
    snippets: [
      {
        markdown,
        selectedText: markdown,
        sourceElement: document.createElement("div"),
        range: document.createRange(),
      },
    ],
  } as unknown as NonNullable<Parameters<typeof usePublicMarkdownCopy>[0]>;
  const { result } = renderHook(() => usePublicMarkdownCopy(snapshot));
  // The owner answer makes the action available, then the app is read once.
  await waitFor(() => expect(result.current.available(snapshot)).toBe(true));
  await waitFor(() => expect(fetched).toHaveLength(2));
  await act(async () => result.current.copyPublic(snapshot));
  expect(mocks.write).toHaveBeenCalledWith(
    "See [~/draft/notes/x.md](<https://draft.example/notes/x.md?ya_access=t>)",
  );
  expect(fetched).toEqual([
    `/projects/${project.id}/file-owner?${new URLSearchParams({ path: "~/draft/notes/x.md" })}`,
    `/projects/${project.id}/app`,
  ]);
});
