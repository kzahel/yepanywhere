import { createContext, useContext } from "react";
import type { LocalMediaSource } from "../components/LocalMediaModal";
import type { SessionTranscriptMedia } from "../lib/sessionTranscriptMedia";

export interface OpenSessionMediaOptions {
  mediaSource?: LocalMediaSource;
  trigger?: HTMLElement | null;
  onClose?: (selectedId: string, jumped: boolean) => void;
  /** A rendered streaming link can precede its committed Markdown augment. */
  pathEntry?: Extract<SessionTranscriptMedia, { source: "path" }>;
}

export type OpenSessionMedia = (
  id: string | undefined,
  options?: OpenSessionMediaOptions,
) => boolean;

/**
 * Kept apart from its provider, whose viewer imports the file and math
 * renderers: the New Session composer's attachment chips read this context
 * and must not load them.
 */
export const SessionMediaGalleryContext =
  createContext<OpenSessionMedia | null>(null);

export function useSessionMediaGallery() {
  return useContext(SessionMediaGalleryContext);
}
