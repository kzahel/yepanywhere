import { projectDisplayName } from "@yep-anywhere/shared";
import type {
  MediaGalleryItem,
  MediaGalleryQuery,
  MediaGallerySource,
} from "@yep-anywhere/shared/media-gallery";
import {
  type MouseEvent,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Link } from "react-router-dom";
import { mediaContentApiPath } from "../api/mediaGalleryClient";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useMediaGalleryEnabled } from "../hooks/useMediaGalleryEnabled";
import { useMediaGalleryPages } from "../hooks/useMediaGalleryPages";
import { useMediaThumb } from "../hooks/useMediaThumb";
import { useProjects } from "../hooks/useProjects";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useServerSettings } from "../hooks/useServerSettings";
import { type MessageKey, useI18n } from "../i18n";
import { THUMB_WIDTH } from "../lib/inlineThumbLoader";
import { createLocalStorageValue } from "../lib/localStorageValue";
import {
  formatAbsoluteTimestamp,
  formatCompactRelativeAge,
} from "../lib/messageAge";
import { UI_KEYS } from "../lib/storageKeys";
import { LocalMediaModal, type MediaSlideTarget } from "./LocalMediaModal";
import styles from "./MediaGalleryView.module.css";
import { SidebarIcons } from "./SidebarNavItem";
import { Badge } from "./ui/Badge";
import { Banner } from "./ui/Banner";
import { Button, ButtonBase } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Field, Select, TextInput } from "./ui/Field";
import { SegmentedControl } from "./ui/SegmentedControl";
import { Spinner } from "./ui/Spinner";

interface MediaGalleryViewProps {
  scope: "server" | "project" | "session";
  projectId?: string;
  sessionId?: string;
  onNavigateToSession?: (href: string) => void;
  compact?: boolean;
}

const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_MAX_LENGTH = 512;
const viewMode = createLocalStorageValue<"grid" | "list">(
  UI_KEYS.mediaGalleryViewMode,
  "grid",
  (value) => (value === "grid" || value === "list" ? value : undefined),
);
const SOURCE_LABELS: Record<MediaGallerySource, MessageKey> = {
  attachment: "mediaGalleryAttachment",
  tool_result: "mediaGalleryTool",
  markdown_path: "mediaGalleryMarkdown",
};

export function MediaGalleryView(props: MediaGalleryViewProps) {
  const enabled = useMediaGalleryEnabled();
  const { sourceKey } = useCurrentSourceRuntime();
  // A disabled gallery refuses every /api/media request with 403.
  if (!enabled) return null;
  if (props.scope === "project" && !props.projectId) return null;
  if (props.scope === "session" && !props.sessionId) return null;
  return (
    <Gallery
      key={JSON.stringify([
        sourceKey,
        props.scope,
        props.projectId,
        props.sessionId,
      ])}
      {...props}
    />
  );
}

function Gallery({
  scope,
  projectId,
  sessionId,
  compact,
  onNavigateToSession,
}: MediaGalleryViewProps) {
  const { t } = useI18n();
  const { settings } = useServerSettings();
  const videoThumbnails = settings?.mediaGallery?.videoThumbnails === true;
  const mode = useSyncExternalStore(
    viewMode.subscribe,
    viewMode.read,
    viewMode.read,
  );
  const [mediaKind, setMediaKind] =
    useState<NonNullable<MediaGalleryQuery["mediaKind"]>>("all");
  const [sourceKind, setSourceKind] =
    useState<NonNullable<MediaGalleryQuery["sourceKind"]>>("all");
  const [projectFilter, setProjectFilter] = useState("");
  const [search, setSearch] = useState("");
  const [dedup, setDedup] = useState(true);
  const query = useMemo<MediaGalleryQuery>(
    () => ({
      projectId: scope === "server" ? projectFilter || undefined : projectId,
      sessionId: scope === "session" ? sessionId : undefined,
      mediaKind,
      sourceKind,
      search: search || undefined,
      dedup,
    }),
    [
      scope,
      projectFilter,
      projectId,
      sessionId,
      mediaKind,
      sourceKind,
      search,
      dedup,
    ],
  );
  const submitSearch = useCallback((value: string) => {
    startTransition(() => setSearch(value));
  }, []);

  return (
    <section
      className={compact ? styles.compact : styles.gallery}
      aria-label={t("mediaGalleryTitle")}
    >
      <div className={styles.filters}>
        <GallerySearch onSearch={submitSearch} />
        {scope === "server" ? (
          <ProjectFilter value={projectFilter} onChange={setProjectFilter} />
        ) : null}
        <Field label={t("mediaGalleryKind")} className={styles.filter}>
          <Select
            className={styles.filterControl}
            touchTarget="large"
            value={mediaKind}
            onChange={(event) =>
              setMediaKind(event.target.value as typeof mediaKind)
            }
          >
            <option value="all">{t("mediaGalleryAllMedia")}</option>
            <option value="image">{t("mediaGalleryImages")}</option>
            <option value="video">{t("mediaGalleryVideos")}</option>
          </Select>
        </Field>
        <Field label={t("mediaGallerySource")} className={styles.filter}>
          <Select
            className={styles.filterControl}
            touchTarget="large"
            value={sourceKind}
            onChange={(event) =>
              setSourceKind(event.target.value as typeof sourceKind)
            }
          >
            <option value="all">{t("mediaGalleryAllSources")}</option>
            <option value="attachment">{t("mediaGalleryAttachments")}</option>
            <option value="tool_result">{t("mediaGalleryToolOutputs")}</option>
            <option value="markdown_path">
              {t("mediaGalleryMarkdownLinks")}
            </option>
          </Select>
        </Field>
      </div>
      <div className={styles.toolbar}>
        <SegmentedControl
          aria-label={t("mediaGalleryLayout")}
          value={mode}
          onChange={viewMode.set}
          options={[
            { value: "grid", label: t("mediaGalleryGrid") },
            { value: "list", label: t("mediaGalleryList") },
          ]}
        />
        <Checkbox
          variant="toolbar"
          touchTarget="large"
          label={t("mediaGalleryCollapseDuplicates")}
          checked={dedup}
          onCheckedChange={setDedup}
        />
      </div>
      <GalleryResults
        key={JSON.stringify(query)}
        query={query}
        mode={mode}
        showSession={scope !== "session"}
        videoThumbnails={videoThumbnails}
        onNavigateToSession={onNavigateToSession}
      />
    </section>
  );
}

const GallerySearch = memo(function GallerySearch({
  onSearch,
}: {
  onSearch: (value: string) => void;
}) {
  const { t } = useI18n();
  const [input, setInput] = useState("");
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) return;
    const timer = setTimeout(() => onSearch(input.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [composing, input, onSearch]);
  return (
    <Field label={t("mediaGallerySearch")} className={styles.search}>
      <TextInput
        type="search"
        touchTarget="large"
        value={input}
        maxLength={SEARCH_MAX_LENGTH}
        placeholder={t("mediaGallerySearchPlaceholder")}
        onChange={(event) => setInput(event.target.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
      />
    </Field>
  );
});

function ProjectFilter({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const { projects } = useProjects();
  const options = useMemo(
    () =>
      projects
        .map((project) => ({
          id: project.id,
          name: projectDisplayName(project),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );
  return (
    <Field label={t("mediaGalleryProject")} className={styles.filter}>
      <Select
        className={styles.filterControl}
        touchTarget="large"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{t("mediaGalleryAllProjects")}</option>
        {options.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </Select>
    </Field>
  );
}

function slideTarget(item: MediaGalleryItem): MediaSlideTarget {
  return {
    path: item.filePath ?? item.label,
    mediaSource: {
      buildApiPath: () => mediaContentApiPath(item.id),
      thumbnailId: item.id,
    },
  };
}

function GalleryResults({
  query,
  mode,
  showSession,
  videoThumbnails,
  onNavigateToSession,
}: {
  query: MediaGalleryQuery;
  mode: ReturnType<typeof viewMode.read>;
  showSession: boolean;
  videoThumbnails: boolean;
  onNavigateToSession?: MediaGalleryViewProps["onNavigateToSession"];
}) {
  const { t } = useI18n();
  const [viewer, setViewer] = useState<{
    items: MediaGalleryItem[];
    index: number;
  } | null>(null);
  const { page, error, loading, refresh, loadMore } = useMediaGalleryPages(
    query,
    viewer !== null,
  );
  const items = page?.items;
  const open = useCallback(
    (index: number) => {
      if (items) setViewer({ items, index });
    },
    [items],
  );
  const close = useCallback(() => setViewer(null), []);
  const step = useCallback((delta: number) => {
    setViewer(
      (current) =>
        current && {
          ...current,
          index:
            (current.index + delta + current.items.length) %
            current.items.length,
        },
    );
  }, []);
  const slide = useMemo(() => {
    if (!viewer) return null;
    const { items, index } = viewer;
    const item = items[index];
    if (!item) return null;
    // Large relay videos are demand loads. Adjacent stills use the viewer's LRU.
    const neighbors = new Set([
      items[(index + items.length - 1) % items.length],
      items[(index + 1) % items.length],
    ]);
    neighbors.delete(item);
    return {
      item,
      target: slideTarget(item),
      prefetchTargets: [...neighbors].flatMap((neighbor) =>
        neighbor?.mediaKind === "image" ? [slideTarget(neighbor)] : [],
      ),
    };
  }, [viewer]);
  const basePath = useRemoteBasePath();
  const indexing = page?.indexing;
  return (
    <>
      {indexing?.inProgress ? (
        <div className={styles.indexing}>
          <span role="status">
            {t("mediaGalleryIndexing", {
              indexed: indexing.indexedSessions,
              total: indexing.totalSessions,
            })}
          </span>
          <Button size="small" disabled={loading} onClick={refresh}>
            {t("mediaGalleryRefresh")}
          </Button>
        </div>
      ) : null}
      {items?.length ? (
        <ul className={mode === "grid" ? styles.grid : styles.list}>
          {items.map((item, index) => (
            <GalleryCard
              key={item.id}
              item={item}
              index={index}
              showSession={showSession}
              videoThumbnails={videoThumbnails}
              basePath={basePath}
              onOpen={open}
              onNavigateToSession={onNavigateToSession}
            />
          ))}
        </ul>
      ) : null}
      {loading && !page ? (
        <div className={styles.status} role="status">
          <Spinner /> {t("mediaGalleryLoading")}
        </div>
      ) : null}
      {!loading && !error && page && !indexing?.inProgress && !items?.length ? (
        <p className={styles.status}>{t("mediaGalleryEmpty")}</p>
      ) : null}
      {error ? (
        <Banner
          tone="error"
          actions={
            <Button onClick={error === "more" ? loadMore : refresh}>
              {t("mediaGalleryRetry")}
            </Button>
          }
        >
          {t("mediaGalleryLoadFailed")}
        </Banner>
      ) : null}
      {page?.nextCursor && !error ? (
        <div className={styles.pagination}>
          <Button disabled={loading} onClick={loadMore}>
            {t(loading ? "mediaGalleryLoading" : "mediaGalleryLoadMore")}
          </Button>
        </div>
      ) : null}
      {slide && viewer ? (
        <LocalMediaModal
          {...slide.target}
          filePath={slide.item.filePath ?? null}
          mediaType={slide.item.mediaKind}
          parentViewerId={null}
          imageNavigation={
            viewer.items.length > 1
              ? {
                  count: viewer.items.length,
                  current: viewer.index + 1,
                  onPrevious: () => step(-1),
                  onNext: () => step(1),
                }
              : undefined
          }
          prefetchTargets={slide.prefetchTargets}
          onClose={close}
        />
      ) : null}
    </>
  );
}

const GalleryCard = memo(function GalleryCard({
  item,
  index,
  showSession,
  videoThumbnails,
  basePath,
  onOpen,
  onNavigateToSession,
}: {
  item: MediaGalleryItem;
  index: number;
  showSession: boolean;
  videoThumbnails: boolean;
  basePath: string;
  onOpen: (index: number) => void;
  onNavigateToSession?: MediaGalleryViewProps["onNavigateToSession"];
}) {
  const { t } = useI18n();
  const { frameRef, url } = useMediaThumb(
    item,
    THUMB_WIDTH.chip,
    videoThumbnails,
  );
  const [failedUrl, setFailedUrl] = useState<string>();
  const path = `${basePath}/projects/${encodeURIComponent(item.projectId)}/sessions/${encodeURIComponent(item.sessionId)}`;
  const href = item.messageId
    ? `${path}?searchMatch=${encodeURIComponent(item.messageId)}`
    : path;
  const followSession = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      !onNavigateToSession ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.button !== 0
    )
      return;
    event.preventDefault();
    onNavigateToSession(href);
  };
  const timestamp = new Date(item.timestampMs);
  const hasTimestamp = Number.isFinite(timestamp.getTime());
  const dimensions =
    item.width && item.height ? `${item.width} / ${item.height}` : undefined;
  const isVideo = item.mediaKind === "video";
  return (
    <li className={styles.card}>
      <ButtonBase className={styles.openItem} onClick={() => onOpen(index)}>
        <span
          className={styles.thumbnail}
          style={{ aspectRatio: dimensions }}
          ref={frameRef}
        >
          {url && url !== failedUrl ? (
            <>
              <img
                src={url}
                alt=""
                decoding="async"
                onError={() => setFailedUrl(url)}
              />
              {isVideo ? (
                <span className={styles.videoBadge} aria-hidden="true">
                  ▶
                </span>
              ) : null}
            </>
          ) : (
            <span className={styles.placeholder}>
              {isVideo ? (
                <>
                  <span aria-hidden="true">▶</span> {t("mediaGalleryVideo")}
                </>
              ) : (
                SidebarIcons.media
              )}
            </span>
          )}
        </span>
        <span className={styles.details}>
          <strong className={styles.label} title={item.filePath ?? item.label}>
            <bdi>{item.label}</bdi>
          </strong>
          <span className={styles.metadata}>
            <Badge size="small">{t(SOURCE_LABELS[item.sourceKind])}</Badge>
            {hasTimestamp ? (
              <time
                dateTime={timestamp.toISOString()}
                title={formatAbsoluteTimestamp(item.timestampMs)}
              >
                {formatCompactRelativeAge(item.timestampMs, Date.now())}
              </time>
            ) : null}
          </span>
          {showSession ? (
            <span className={styles.origin}>
              <bdi>{item.sessionTitle || t("mediaGalleryUntitledSession")}</bdi>
              {item.projectName ? <bdi>{item.projectName}</bdi> : null}
            </span>
          ) : null}
        </span>
      </ButtonBase>
      {showSession || item.messageId ? (
        <Link to={href} className={styles.sessionLink} onClick={followSession}>
          {t(
            showSession
              ? "mediaGalleryOpenSession"
              : "mediaGalleryJumpToMessage",
          )}
        </Link>
      ) : null}
    </li>
  );
});
