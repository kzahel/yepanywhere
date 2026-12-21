import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LocalMediaModal,
  type LocalMediaSource,
} from "../components/LocalMediaModal";
import { useI18n } from "../i18n";
import { findTranscriptMarkdownImage } from "../lib/turnInlineMedia";
import { programmaticFocus } from "../lib/programmaticFocus";
import {
  collectSessionTranscriptMedia,
  type SessionTranscriptMedia,
} from "../lib/sessionTranscriptMedia";
import { resolveTranscriptMediaSource } from "../lib/transcriptMediaSources";
import { usePublicShareContext } from "./PublicShareContext";
import {
  RememberedDisclosureStateProvider,
  type RememberedDisclosureStateRegistry,
} from "./RememberedDisclosureStateContext";
import { useOptionalSessionMetadata } from "./SessionMetadataContext";
import { useCurrentSourceRuntime } from "./SourceRuntimeContext";

type ScrollToRenderId = (
  id: string,
  behavior: ScrollBehavior,
  align: "center",
  showMotionCue: boolean,
  questionId?: string,
  onResolved?: (found: boolean) => void,
) => void;

interface OpenOptions {
  mediaSource?: LocalMediaSource;
  trigger?: HTMLElement | null;
  onClose?: (selectedId: string, jumped: boolean) => void;
  /** A rendered streaming link can precede its committed Markdown augment. */
  pathEntry?: Extract<SessionTranscriptMedia, { source: "path" }>;
}

type OpenMedia = (id: string | undefined, options?: OpenOptions) => boolean;
interface SelectedGallery {
  openSeq: number;
  entries: readonly SessionTranscriptMedia[];
  initialId: string;
  options: OpenOptions;
}

const SessionMediaGalleryContext = createContext<OpenMedia | null>(null);

export function useSessionMediaGallery() {
  return useContext(SessionMediaGalleryContext);
}

export function SessionMediaGalleryProvider({
  children,
  items,
  scrollToRenderId,
  registry,
}: {
  children?: ReactNode;
  items: readonly RenderItem[];
  scrollToRenderId?: ScrollToRenderId;
  registry?: RememberedDisclosureStateRegistry;
}) {
  const itemsRef = useRef(items);
  const catalogRef = useRef<{
    items: readonly RenderItem[];
    entries: SessionTranscriptMedia[];
  }>(null);
  useLayoutEffect(() => {
    itemsRef.current = items;
    if (catalogRef.current?.items !== items) catalogRef.current = null;
  }, [items]);

  const [selected, setSelected] = useState<SelectedGallery | null>(null);
  const openSeqRef = useRef(0);
  const open = useCallback<OpenMedia>((id, options = {}) => {
    if (!id) return false;
    const currentItems = itemsRef.current;
    catalogRef.current ??= {
      items: currentItems,
      entries: collectSessionTranscriptMedia(currentItems),
    };
    let entries = catalogRef.current.entries;
    const existingIndex = entries.findIndex((entry) => entry.id === id);
    let opened = entries[existingIndex];
    if (options.pathEntry && opened?.path !== options.pathEntry.path) {
      const pathEntry = options.pathEntry;
      entries = [...entries];
      if (existingIndex >= 0) {
        entries[existingIndex] = pathEntry;
      } else {
        const order = new Map(
          currentItems.map((item, index) => [item.id, index]),
        );
        const sourceIndex = order.get(pathEntry.sourceItemId);
        if (sourceIndex === undefined) return false;
        const next = entries.findIndex(
          (entry) => (order.get(entry.sourceItemId) ?? -1) > sourceIndex,
        );
        const index = next === -1 ? entries.length : next;
        entries.splice(index, 0, pathEntry);
      }
      opened = pathEntry;
    }
    if (opened?.mediaType !== "image") return false;
    openSeqRef.current += 1;
    setSelected({
      openSeq: openSeqRef.current,
      entries: entries.filter((entry) => entry.mediaType === "image"),
      initialId: id,
      options: {
        ...options,
        trigger:
          options.trigger ??
          (document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null),
      },
    });
    return true;
  }, []);
  const close = useCallback(() => setSelected(null), []);
  return (
    <SessionMediaGalleryContext.Provider value={open}>
      {registry ? (
        <RememberedDisclosureStateProvider registry={registry}>
          {children}
        </RememberedDisclosureStateProvider>
      ) : (
        children
      )}
      {selected && (
        <SessionMediaGalleryViewer
          key={selected.openSeq}
          selected={selected}
          onClose={close}
          scrollToRenderId={scrollToRenderId}
        />
      )}
    </SessionMediaGalleryContext.Provider>
  );
}

function SessionMediaGalleryViewer({
  selected,
  onClose,
  scrollToRenderId,
}: {
  selected: SelectedGallery;
  onClose: () => void;
  scrollToRenderId?: ScrollToRenderId;
}) {
  const { t } = useI18n();
  const { entries, initialId, options } = selected;
  const session = useOptionalSessionMetadata();
  const projectId = session?.projectId;
  const sessionId = session?.sessionId;
  const share = usePublicShareContext();
  const { transport } = useCurrentSourceRuntime();
  const unavailable = t("inlineImageUnavailable");
  const [index, setIndex] = useState(() =>
    entries.findIndex((entry) => entry.id === initialId),
  );
  const sources = useMemo(() => {
    const resolveSource = (entry: SessionTranscriptMedia) =>
      resolveTranscriptMediaSource(entry, {
        projectId,
        sessionId,
        share,
        transport,
        unavailable,
      });
    return entries.map((entry) => ({
      path: entry.path,
      mediaSource:
        (entry.id === initialId ? options.mediaSource : undefined) ??
        resolveSource(entry),
    }));
  }, [
    entries,
    initialId,
    options.mediaSource,
    projectId,
    sessionId,
    share,
    transport,
    unavailable,
  ]);
  const opening = entries.find(({ id }) => id === initialId);
  const openingFilePath =
    opening?.filePath === undefined
      ? (opening?.path ?? null)
      : opening.filePath;
  const count = entries.length;
  const relativeIndex = (offset: number) => (index + offset + count) % count;
  const entry = entries[index];

  const target = sources[index];
  const previous = relativeIndex(-1);
  const next = relativeIndex(1);
  const prefetchTargets = useMemo(
    () =>
      count > 1
        ? [...new Set([next, previous])].flatMap(
            (adjacent) => sources[adjacent] ?? [],
          )
        : undefined,
    [sources, count, next, previous],
  );

  const close = useCallback(() => {
    onClose();
    if (options.onClose && entry) {
      options.onClose(entry.id, false);
    } else {
      requestAnimationFrame(() => programmaticFocus(options.trigger));
    }
  }, [entry, onClose, options]);

  const jumpToSource = useCallback(() => {
    onClose();
    if (!entry || !scrollToRenderId) return;
    options.onClose?.(entry.id, true);
    const transcript = options.trigger?.closest("[data-message-list]");
    requestAnimationFrame(() => {
      scrollToRenderId(
        entry.sourceItemId,
        "smooth",
        "center",
        true,
        undefined,
        (found) => {
          if (!found) return;
          const row = (transcript ?? document).querySelector<HTMLElement>(
            `[data-render-id="${CSS.escape(entry.sourceItemId)}"]`,
          );
          const control = row?.querySelector<HTMLElement>(
            `[data-transcript-media-id="${CSS.escape(entry.id)}"]`,
          );
          const markdown =
            row && entry.markdownSourceIndex !== undefined
              ? findTranscriptMarkdownImage(
                  row,
                  entry.markdownSourceIndex,
                  entry.embedded,
                )
              : null;
          const focusTarget = control ?? markdown ?? row;
          if (
            focusTarget &&
            (focusTarget === row || entry.embedded) &&
            !focusTarget.hasAttribute("tabindex")
          ) {
            focusTarget.tabIndex = -1;
          }
          programmaticFocus(focusTarget, { preventScroll: true });
        },
      );
    });
  }, [entry, onClose, options, scrollToRenderId]);
  const transcriptGallery = useMemo(
    () => ({
      filePath: openingFilePath,
      jumpToSource: scrollToRenderId ? jumpToSource : undefined,
    }),
    [openingFilePath, jumpToSource, scrollToRenderId],
  );
  if (!entry) return null;

  return (
    <LocalMediaModal
      path={entry.path}
      filePath={entry.filePath}
      mediaType="image"
      mediaSource={target?.mediaSource}
      imageNavigation={
        count > 1
          ? {
              count,
              current: index + 1,
              onPrevious: () =>
                setIndex((current) => (current - 1 + count) % count),
              onNext: () => setIndex((current) => (current + 1) % count),
            }
          : undefined
      }
      prefetchTargets={prefetchTargets}
      onClose={close}
      transcriptGallery={transcriptGallery}
    />
  );
}
