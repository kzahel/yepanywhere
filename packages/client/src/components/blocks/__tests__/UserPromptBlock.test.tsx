import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionMetadataProvider } from "../../../contexts/SessionMetadataContext";
import { I18nProvider } from "../../../i18n";
import type { ContentBlock } from "../../../types";
import { UserPromptBlock } from "../UserPromptBlock";

function mockImageFetch() {
  const fetch = vi
    .fn()
    .mockImplementation(
      async () => new Response(new Blob(["image data"], { type: "image/png" })),
    );
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => "blob:attachment-image";
      static override revokeObjectURL = () => {};
    },
  );
  return fetch;
}

describe("UserPromptBlock", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows events and folds only instructions and paths from combined boss digests", () => {
    const intro = "News of the sessions under you.\nKeep  this spacing.";
    const content = `<ya-boss>
${intro}
- Build (release) (session a, claude, idle): Task complete now — Passed (all)
  conversation: /tmp/a
- Review (session b, codex, idle): asks: Ship?
  Step complete now — Checked
  async ask: Which branch?
</ya-boss>

News of the sessions under you.`;
    render(
      <I18nProvider>
        <UserPromptBlock content={content} />
      </I18nProvider>,
    );
    expect(screen.getByText("Build (release)").tagName).toBe("STRONG");
    const event = screen.getByText("Task complete now — Passed (all)");
    expect(event.className).toBeTruthy();
    for (const text of [
      "asks: Ship?",
      "Step complete now — Checked",
      "async ask: Which branch?",
    ]) {
      expect(screen.getByText(text).className).toBe(event.className);
    }
    const toggle = screen.getByLabelText("Boss instructions and file paths");
    expect(toggle.title).toBe(intro);
    expect(screen.queryByText("conversation: /tmp/a")).toBeNull();
    const note = toggle.closest("[data-boss-note]")!;
    expect(note.textContent).not.toContain(intro);
    fireEvent.click(toggle);
    expect(note.textContent).toContain(intro);
    expect(screen.getByText("conversation: /tmp/a").className).not.toBe(
      event.className,
    );
    fireEvent.click(screen.getByText("Yep Anywhere told the boss"));
    expect(screen.queryByText("Build (release)")).toBeNull();
    expect(
      screen.queryByLabelText("Boss instructions and file paths"),
    ).toBeNull();
  });

  it("folds a boss's first instructions when they list no sessions", () => {
    const rules = "You are the boss.\n\n- Rule one.\n- Rule two.\n\n(none yet)";
    render(
      <I18nProvider>
        <UserPromptBlock content={`<ya-boss>\n${rules}\n</ya-boss>\n\nOK`} />
      </I18nProvider>,
    );
    expect(screen.queryByText(/Rule one/)).toBeNull();
    fireEvent.click(screen.getByLabelText("Boss instructions and file paths"));
    expect(screen.getByText(/Rule one/)).toBeDefined();
  });

  it("separates news from a roster delivered in the same turn", () => {
    const content = `<ya-boss>
Roster
- Build (session a, idle)

News
- Build (session a, Done)
  Session marked Done.
</ya-boss>

OK`;
    render(
      <I18nProvider>
        <UserPromptBlock content={content} />
      </I18nProvider>,
    );
    const toggle = screen.getByLabelText("Boss instructions and file paths");
    expect(toggle.title).toBe("Roster\n\nNews");
    expect(screen.getByText("Session marked Done.")).toBeDefined();
  });

  it("keeps unstructured boss notes readable without an extra disclosure", () => {
    render(
      <I18nProvider>
        <UserPromptBlock
          content={"<ya-boss>\nCoordination ended.\n</ya-boss>\n\nOK"}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("Coordination ended.")).toBeDefined();
    expect(
      screen.queryByLabelText("Boss instructions and file paths"),
    ).toBeNull();
  });

  it("renders Codex input_image blocks as uploaded file metadata", () => {
    const content: ContentBlock[] = [
      {
        type: "text",
        text: "Please review this screenshot.\n<image>\nThanks.",
      },
      {
        type: "input_image",
        image_url: "data:image/png;base64,AAAA",
      },
    ];

    render(
      <I18nProvider>
        <UserPromptBlock content={content} />
      </I18nProvider>,
    );

    expect(screen.getByText(/Please review this screenshot\./)).toBeDefined();
    expect(screen.getByText(/Thanks\./)).toBeDefined();
    expect(screen.queryByText("<image>")).toBeNull();
    expect(screen.getByText(/pasted-image-1\.png/)).toBeDefined();
    expect(screen.queryByText(/data:image\/png;base64/i)).toBeNull();
  });

  it.each(["input_image", "image"] as const)(
    "opens the image viewer for a %s attachment",
    async (type) => {
      const fetch = mockImageFetch();
      const content: ContentBlock[] = [
        {
          type: "text",
          text: "Please review this screenshot.\n<image>\nThanks.",
        },
        type === "image"
          ? {
              type,
              source: { type: "base64", media_type: "image/png", data: "AAAA" },
            }
          : { type, image_url: "data:image/png;base64,AAAA" },
      ];

      render(
        <I18nProvider>
          <UserPromptBlock content={content} />
        </I18nProvider>,
      );

      const attachmentButton = screen.getByRole("button", {
        name: /pasted-image-1\.png/i,
      });
      fireEvent.click(attachmentButton);

      expect(
        await screen.findByRole("img", { name: /pasted-image-1\.png/i }),
      ).toBeDefined();
      expect(fetch).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
    },
  );

  it("uses file_path name for Codex input_image attachments", async () => {
    const content: ContentBlock[] = [
      {
        type: "text",
        text: "Annotated image:\n<image>",
      },
      {
        type: "input_image",
        file_path: "/tmp/codex-images/annotated-shot.jpg",
      },
    ];

    render(
      <I18nProvider>
        <UserPromptBlock content={content} />
      </I18nProvider>,
    );

    // Let the chip's attachment-cache load settle (it rejects in jsdom)
    // before the test ends, so its setState lands inside act.
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());

    expect(screen.getByText(/Annotated image:/)).toBeDefined();
    expect(screen.queryByText("<image>")).toBeNull();
    expect(screen.getByText(/annotated-shot\.jpg/)).toBeDefined();
  });

  it("shows Windows opened-file metadata by filename", () => {
    const path = "C:\\Users\\user\\Documents\\code\\playbox\\src\\app.ts";
    const content = `<ide_opened_file>The user opened the file ${path} in the IDE.</ide_opened_file>Question`;

    render(
      <I18nProvider>
        <UserPromptBlock content={content} />
      </I18nProvider>,
    );

    expect(screen.getByText("app.ts")).toBeDefined();
    expect(screen.queryByText(path)).toBeNull();
  });

  it("orders actions and starts with containment-safe one-column packing", () => {
    render(
      <I18nProvider>
        <UserPromptBlock
          content={"Please handle this long user turn. ".repeat(5)}
          onCorrect={vi.fn()}
          onForkBefore={vi.fn()}
          onForkAfter={vi.fn()}
          onForkAfterSummary={vi.fn()}
          onTrimBefore={vi.fn()}
        />
      </I18nProvider>,
    );

    const container = screen
      .getByText(/Please handle this long user turn/)
      .closest<HTMLElement>("[data-user-prompt-container]");
    expect(
      container?.style.getPropertyValue("--user-prompt-action-count"),
    ).toBe("4");
    expect(
      container?.style.getPropertyValue("--user-prompt-action-columns"),
    ).toBe("1");
    expect(container?.style.getPropertyValue("--user-prompt-action-rows")).toBe(
      "4",
    );

    const actionLabels = Array.from(
      container?.querySelectorAll("[data-user-prompt-actions] button") ?? [],
    ).map((button) => button.getAttribute("aria-label"));
    expect(actionLabels).toEqual([
      "Copy message text",
      "Edit latest message",
      "Fork from this turn",
      "Show starting here",
    ]);
  });

  it("offers after but not before for a first-turn fork menu", () => {
    const onForkAfter = vi.fn();
    render(
      <I18nProvider>
        <UserPromptBlock
          content="First request"
          onForkAfter={onForkAfter}
          onForkAfterSummary={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Fork from this turn" }),
    );
    expect(
      screen.queryByRole("menuitem", { name: "Before this turn" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "After this turn" }));
    expect(onForkAfter).toHaveBeenCalledTimes(1);
  });

  it("keeps plain forks when fork with summary is unavailable", () => {
    // Routed sessions refuse fork with summary but still fork transcripts.
    const onForkBefore = vi.fn();
    render(
      <I18nProvider>
        <UserPromptBlock
          content="Routed request"
          onForkBefore={onForkBefore}
          onForkAfter={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Fork from this turn" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "After this turn" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("menuitem", { name: "After with summary…" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Before this turn" }));
    expect(onForkBefore).toHaveBeenCalledTimes(1);
  });

  it("keeps before available while disabling active after actions", () => {
    render(
      <I18nProvider>
        <UserPromptBlock
          content="Active later request"
          onForkBefore={vi.fn()}
          onForkAfter={vi.fn()}
          onForkAfterSummary={vi.fn()}
          forkAfterDisabled
        />
      </I18nProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Fork from this turn" }),
    );
    expect(
      screen
        .getByRole("menuitem", {
          name: "Before this turn",
        })
        .getAttribute("aria-disabled") === "true",
    ).toBe(false);
    expect(
      screen
        .getByRole("menuitem", {
          name: "After this turn",
        })
        .getAttribute("aria-disabled") === "true",
    ).toBe(true);
    expect(
      screen
        .getByRole("menuitem", {
          name: "After with summary…",
        })
        .getAttribute("aria-disabled") === "true",
    ).toBe(true);
  });

  it("marks an unconfirmed send with a margin tag whose tap explains it", () => {
    render(
      <I18nProvider>
        <UserPromptBlock content="hello there" deliveryState="sent" />
      </I18nProvider>,
    );

    const bubble = screen
      .getByText("hello there")
      .closest("[data-message-user-prompt]");
    expect(bubble?.hasAttribute("data-user-prompt-unconfirmed")).toBe(true);

    const marker = screen.getByRole("button", {
      name: /waiting for the session to record it/i,
    });
    expect(marker.textContent).toBe("sent");
    expect(marker.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(marker);
    expect(marker.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("status").textContent).toMatch(
      /isn't recorded in the session yet/,
    );

    fireEvent.click(marker);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders a confirmed send as the plain bubble with no marker", () => {
    render(
      <I18nProvider>
        <UserPromptBlock content="hello there" deliveryState="confirmed" />
      </I18nProvider>,
    );

    const bubble = screen
      .getByText("hello there")
      .closest("[data-message-user-prompt]");
    expect(bubble?.hasAttribute("data-user-prompt-unconfirmed")).toBe(false);
    expect(screen.queryByText("sent")).toBeNull();
  });

  it("does not fetch uploaded image previews until opened", async () => {
    const fetch = mockImageFetch();
    const remotePath =
      "/api/projects/proj/sessions/session/upload/123e4567-e89b-12d3-a456-426614174000_photo.jpg";
    const content: ContentBlock[] = [
      {
        type: "text",
        text: "Attached image:\n<image>",
      },
      {
        type: "input_image",
        file_path:
          "/home/graehl/.yep-anywhere/uploads/proj/session/123e4567-e89b-12d3-a456-426614174000_photo.jpg",
      },
    ];

    render(
      <I18nProvider>
        <UserPromptBlock content={content} />
      </I18nProvider>,
    );

    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /photo\.jpg/i }));
    expect(
      await screen.findByRole("img", { name: /photo\.jpg$/ }),
    ).toBeTruthy();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      remotePath,
      expect.anything(),
    );
  });

  it.each([
    [
      "app-data",
      "/home/user/.yep-anywhere/projects/0123456789abcdef0123456789abcdef/attachments/session-a/123e4567-e89b-12d3-a456-426614174000_photo.jpg",
    ],
    [
      "project-local",
      "/workspace/project/.yep/attachments/session-a/123e4567-e89b-12d3-a456-426614174000_photo.jpg",
    ],
  ])(
    "routes a persisted %s attachment by its physical session directory",
    async (_storageMode, filePath) => {
      // The viewed logical session id differs from the path's directory
      // (provisional first-turn id, fork source id); the URL must carry the
      // physical directory so the server's exact lookup hits.
      const fetch = mockImageFetch();
      const remotePath =
        "/api/projects/project-a/sessions/session-a/upload/123e4567-e89b-12d3-a456-426614174000_photo.jpg";
      const content = `Attached image\n\nUser uploaded files:\n- [photo.jpg](<${filePath}>) (6 kb, image/jpeg, 277x100)`;

      render(
        <SessionMetadataProvider
          projectId="project-a"
          projectPath="/workspace/project"
          sessionId="logical-session-b"
        >
          <I18nProvider>
            <UserPromptBlock content={content} />
          </I18nProvider>
        </SessionMetadataProvider>,
      );

      expect(fetch).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /photo\.jpg/i }));
      expect(
        await screen.findByRole("img", { name: "photo.jpg" }),
      ).toBeTruthy();
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        remotePath,
        expect.anything(),
      );
    },
  );
});
