import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ArtifactFile, UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ArtifactFilesAction } from "../ArtifactFilesAction";

const mocks = vi.hoisted(() => ({
  current: "0.15.2",
  creatable: true,
  permitted: true,
  files: vi.fn(),
  shareUrl: vi.fn(),
  clipboard: vi.fn(),
}));
vi.mock("../../hooks/useVersion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useVersion")>()),
  useRetainedVersionInfo: () => ({ current: mocks.current }),
}));
vi.mock("../../hooks/useActingPrincipal", () => ({
  useCanUseBearerGrants: () => mocks.permitted,
}));
vi.mock("../../hooks/usePublicFileSharesCreatable", () => ({
  usePublicFileSharesCreatable: () => mocks.creatable,
}));
vi.mock("../../api/artifactFiles", () => ({ fetchArtifactFiles: mocks.files }));
vi.mock("../../lib/publicFileShareLink", () => ({
  reuseOrCreatePublicFileShareUrl: mocks.shareUrl,
}));
vi.mock("../../lib/clipboard", () => ({
  writeClipboardTextLater: mocks.clipboard,
}));
vi.mock("../FilePathLink", () => ({
  FilePathLink: ({ filePath }: { filePath: string }) => (
    <a href="#file">{filePath}</a>
  ),
}));

const projectId = "cHJvamVjdA" as UrlProjectId;
const file = (
  role: ArtifactFile["role"],
  relativePath: string,
): ArtifactFile => ({
  role,
  path: `/project/${relativePath}`,
  owner: { projectId, projectPath: "/project", relativePath },
});
const show = () =>
  render(
    <I18nProvider>
      <ArtifactFilesAction
        artifactUrl="http://artifacts.test/a/t/talk.html"
        opensInNewTab={false}
      />
    </I18nProvider>,
  );
const trigger = () =>
  screen.queryByRole("button", { name: "Share or open files" });
const copyButtons = () =>
  screen.queryAllByRole("button", { name: "Copy public link" });

beforeEach(() => {
  mocks.current = "0.15.2";
  mocks.creatable = true;
  mocks.permitted = true;
  mocks.files.mockReset().mockResolvedValue({
    files: [file("page", "talk.html"), file("source", "talk.md")],
  });
  mocks.shareUrl.mockReset().mockResolvedValue("https://share.test/link");
  mocks.clipboard.mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

it("is absent, and asks nothing, on older servers and for limited users", () => {
  mocks.current = "0.15.1";
  show();
  expect(trigger()).toBeNull();
  cleanup();
  mocks.current = "0.15.2";
  mocks.permitted = false;
  show();
  expect(trigger()).toBeNull();
  expect(mocks.files).not.toHaveBeenCalled();
});

it("shows the link to copy by hand when the clipboard refuses it", async () => {
  mocks.clipboard.mockResolvedValue(false);
  show();
  fireEvent.click(trigger()!);
  await screen.findByText("Page");
  fireEvent.click(copyButtons()[0]!);
  const manual = await screen.findByRole<HTMLInputElement>("textbox");
  expect(manual.value).toBe("https://share.test/link");
});

it("reports a refused share beside the file it was for", async () => {
  mocks.shareUrl.mockRejectedValue(new Error("Relay is offline"));
  show();
  fireEvent.click(trigger()!);
  await screen.findByText("Page");
  fireEvent.click(copyButtons()[1]!);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Relay is offline",
  );
  expect(copyButtons()).toHaveLength(2);
});

it("offers no public link for a file outside every project", async () => {
  mocks.files.mockResolvedValue({
    files: [{ role: "page", path: "/tmp/loose.html", owner: null }],
  });
  show();
  fireEvent.click(trigger()!);
  await screen.findByText("loose.html");
  expect(copyButtons()).toHaveLength(0);
  expect(screen.getByText(/Outside every project/)).toBeTruthy();
  expect(screen.getByText(/No source file was found/)).toBeTruthy();
});
