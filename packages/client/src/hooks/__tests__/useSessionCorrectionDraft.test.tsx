// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import {
  type ComposerAttachment,
  revokeAttachmentPreviewUrls,
} from "../../lib/sessionComposerAttachments";
import type { DraftControls } from "../useDraftPersistence";
import { useSessionCorrectionDraft } from "../useSessionCorrectionDraft";

const revoke = vi.fn();

beforeEach(() => {
  revoke.mockReset();
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, { revokeObjectURL: revoke }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const attachment = (name: string) =>
  ({
    id: name,
    originalName: name,
    name,
    size: 1,
    mimeType: "image/png",
    previewUrl: `blob:${name}`,
  }) as unknown as ComposerAttachment;

/** The hook over a composer holding a draft and one attachment. */
function openComposer() {
  let draft = "Half-written note";
  const releaseComposer = vi.fn();
  const attachmentsRef = { current: [attachment("aside")] };
  const setComposerAttachments = (
    next:
      | readonly ComposerAttachment[]
      | ((
          previous: readonly ComposerAttachment[],
        ) => readonly ComposerAttachment[]),
    options?: { revokeRemovedPreviewUrls?: boolean },
  ) => {
    const previous = attachmentsRef.current;
    attachmentsRef.current = [
      ...(typeof next === "function" ? next(previous) : next),
    ];
    if (options?.revokeRemovedPreviewUrls)
      revokeAttachmentPreviewUrls(
        previous.filter((item) => !attachmentsRef.current.includes(item)),
      );
  };
  const controls = {
    getDraft: () => draft,
    setDraft: (text: string) => {
      draft = text;
    },
  } as unknown as DraftControls;
  const hook = renderHook(
    () =>
      useSessionCorrectionDraft({
        attachmentsRef,
        deferredMessages: [],
        draftControlsRef: { current: controls },
        isDomLingerParked: false,
        lastComposerSubmissionRef: { current: null },
        releaseComposer,
        sessionId: "session",
        setComposerAttachments,
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider>
          <ToastProvider>{children}</ToastProvider>
        </I18nProvider>
      ),
    },
  );
  return {
    attachmentsRef,
    releaseComposer,
    draft: () => draft,
    setDraft: controls.setDraft,
    edit: () =>
      act(() =>
        hook.result.current.handleCorrectLatestUserMessage(
          "message",
          "Sent text",
        ),
      ),
    cancel: () => act(() => hook.result.current.handleCancelCorrection()),
    finish: () => act(() => hook.result.current.setCorrectionDraft(null)),
  };
}

it("returns the draft and attachment set aside by the first correction, discarding a later one's", () => {
  const composer = openComposer();
  composer.edit();
  expect(composer.draft()).toBe("Sent text");
  expect(composer.attachmentsRef.current).toEqual([]);

  composer.attachmentsRef.current = [attachment("discarded")];
  composer.edit();
  expect(revoke.mock.calls).toEqual([["blob:discarded"]]);

  composer.cancel();
  expect(composer.draft()).toBe("Half-written note");
  expect(composer.attachmentsRef.current).toMatchObject([{ id: "aside" }]);
  expect(revoke).toHaveBeenCalledTimes(1);
});

it("forgets the set-aside draft once a correction is sent", () => {
  const composer = openComposer();
  composer.edit();
  composer.finish();
  expect(revoke.mock.calls).toEqual([["blob:aside"]]);

  // Sending cleared the composer; Cancel must not bring the old draft back.
  composer.attachmentsRef.current = [];
  composer.edit();
  composer.cancel();
  expect(composer.draft()).not.toBe("Half-written note");
  expect(composer.attachmentsRef.current).toEqual([]);
});

it("sets aside the draft a reply to another session gives back", () => {
  const composer = openComposer();
  composer.releaseComposer.mockImplementation(() =>
    composer.setDraft("The page's own draft"),
  );
  composer.setDraft("> Quoted question?\n\nHalf an answer");
  composer.edit();
  expect(composer.draft()).toBe("Sent text");
  composer.cancel();
  expect(composer.draft()).toBe("The page's own draft");
});
