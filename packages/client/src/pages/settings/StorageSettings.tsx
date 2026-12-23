import rowsStyles from "./SettingsRows.module.css";
import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import {
  DEFAULT_MEDIA_GALLERY_SETTINGS,
  MAX_MEDIA_GALLERY_RECENT_DAYS,
  MIN_MEDIA_GALLERY_RECENT_DAYS,
  normalizeMediaGallerySettings,
  type MediaGallerySettings,
  type MediaGalleryStatus,
} from "@yep-anywhere/shared/media-gallery";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  clearMediaGalleryCache,
  fetchMediaGalleryStatus,
} from "../../api/mediaGalleryClient";
import { Badge } from "../../components/ui/Badge";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import {
  type SegmentedOption,
  SegmentedControl,
} from "../../components/ui/SegmentedControl";
import { TextInput } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import { useCurrentSourceRuntime } from "../../contexts/SourceRuntimeContext";
import {
  type ServerSettingsUpdate,
  useServerSettings,
} from "../../hooks/useServerSettings";
import { useVersion } from "../../hooks/useVersion";
import { useI18n } from "../../i18n";
import { mediaThumbCache } from "../../lib/mediaThumbCache";
import { formatBytes } from "../gitDiffPreviewContent";
import { SettingsItem } from "./SettingsItem";
import { useSettingsPaneTitle } from "./SettingsPaneTitleContext";
import { HideInSettingsSearch } from "./SettingsSearchContext";
import { SettingsSection } from "./SettingsSection";
import { useSettingsUndoBaseline } from "./SettingsUndoContext";
import styles from "./StorageSettings.module.css";

type StorageOption<T extends string> = SegmentedOption<T> & { label: string };

/** A stacked card group whose change saves; the default carries a badge. */
function StorageChoices<T extends string>({
  label,
  options,
  defaultValue,
  value,
  onChange,
}: {
  label: string;
  options: StorageOption<T>[];
  defaultValue: T;
  value: T;
  onChange: (value: T) => void;
}) {
  const { t } = useI18n();
  return (
    <SegmentedControl
      aria-label={label}
      variant="cards"
      layout="stack"
      activation="manual"
      value={value}
      onChange={onChange}
      options={options.map((option) => ({
        ...option,
        ariaLabel: option.label,
        label: (
          <span className={styles.choiceHeading}>
            <span>{option.label}</span>
            {option.value === defaultValue && (
              <Badge tone="accent">{t("storageChoiceDefault")}</Badge>
            )}
          </span>
        ),
      }))}
    />
  );
}

export function StorageSettings() {
  const { t } = useI18n();
  useSettingsPaneTitle(t("storageSettingsTitle"));

  const { settings, isLoading, error, updateSettings } = useServerSettings();
  const { version } = useVersion();
  const projectLocation = settings?.projectDirectoryStorage ?? "app-data";
  const mediaPreservation =
    settings?.toolResultMediaPreservation ?? "on-demand";
  // An older server has no gallery setting to change; omit it entirely.
  const hasMediaGallery = serverHasCapability(
    version,
    SERVER_CAPABILITIES.mediaGallery,
  );
  const mediaGallery = useMemo(
    () =>
      hasMediaGallery
        ? settings?.mediaGallery
          ? normalizeMediaGallerySettings(settings.mediaGallery)
          : DEFAULT_MEDIA_GALLERY_SETTINGS
        : undefined,
    [hasMediaGallery, settings?.mediaGallery],
  );

  const undoState = useMemo(
    () =>
      settings
        ? {
            projectLocation,
            mediaPreservation,
            ...(mediaGallery ? { mediaGallery } : {}),
          }
        : null,
    [mediaGallery, mediaPreservation, projectLocation, settings],
  );
  const restoreUndoState = useCallback(
    (snapshot: NonNullable<typeof undoState>) => {
      void updateSettings({
        projectDirectoryStorage: snapshot.projectLocation,
        toolResultMediaPreservation: snapshot.mediaPreservation,
        ...(snapshot.mediaGallery
          ? { mediaGallery: { ...snapshot.mediaGallery } }
          : {}),
      }).catch(() => {
        // The hook keeps the actionable error visible in this pane.
      });
    },
    [updateSettings],
  );
  useSettingsUndoBaseline(undoState, restoreUndoState);

  if (isLoading) {
    return <SettingsSection description={t("storageSettingsLoading")} />;
  }

  return (
    <SettingsSection
      shared
      description={t("storageSettingsDescription")}
      keywords={[".yep", ".attachments", "YEP_DATA_DIR"]}
      doc="topics/storage-settings.md"
    >
      <div className={rowsStyles.group} data-settings-group>
        <SettingsItem
          id="project-data-location"
          className={styles.setting}
          label={t("projectDataLocationTitle")}
          description={t("projectDataLocationDescription")}
          keywords={[".yep", ".attachments", "YEP_DATA_DIR"]}
          valueText={
            projectLocation === "project"
              ? t("projectDataLocationProject")
              : t("projectDataLocationAppData")
          }
        >
          <StorageChoices
            label={t("projectDataLocationTitle")}
            defaultValue="app-data"
            value={projectLocation}
            options={[
              {
                value: "app-data",
                label: t("projectDataLocationAppData"),
                description: t("projectDataLocationAppDataDescription"),
              },
              {
                value: "project",
                label: t("projectDataLocationProject"),
                description: t("projectDataLocationProjectDescription"),
              },
            ]}
            onChange={(next) => {
              void updateSettings({ projectDirectoryStorage: next }).catch(
                () => {
                  // The hook keeps the actionable error visible in this pane.
                },
              );
            }}
          />
        </SettingsItem>

        <SettingsItem
          id="tool-result-images"
          className={styles.setting}
          label={t("toolResultImagesStorageTitle")}
          description={t("toolResultImagesStorageDescription")}
          keywords={["tool results", "image", "preserve", "storage"]}
          valueText={
            mediaPreservation === "preserve"
              ? t("toolResultImagesPreserve")
              : t("toolResultImagesOnDemand")
          }
        >
          <StorageChoices
            label={t("toolResultImagesStorageTitle")}
            defaultValue="on-demand"
            value={mediaPreservation}
            options={[
              {
                value: "on-demand",
                label: t("toolResultImagesOnDemand"),
                description: t("toolResultImagesOnDemandDescription"),
              },
              {
                value: "preserve",
                label: t("toolResultImagesPreserve"),
                description: t("toolResultImagesPreserveDescription"),
              },
            ]}
            onChange={(next) => {
              void updateSettings({ toolResultMediaPreservation: next }).catch(
                () => {
                  // The hook keeps the actionable error visible in this pane.
                },
              );
            }}
          />
        </SettingsItem>

        {mediaGallery && (
          <MediaGalleryControls
            value={mediaGallery}
            updateSettings={updateSettings}
          />
        )}
      </div>
      <HideInSettingsSearch>
        {error && <Banner tone="error">{error}</Banner>}
      </HideInSettingsSearch>
    </SettingsSection>
  );
}

/**
 * The opt-in indexed gallery. Recent backfill and its window appear only once
 * they would take effect, so the default state reads as one switch.
 */
function MediaGalleryControls({
  value,
  updateSettings,
}: {
  value: MediaGallerySettings;
  updateSettings: (updates: ServerSettingsUpdate) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const { sourceKey, transport } = useCurrentSourceRuntime();
  const [status, setStatus] = useState<MediaGalleryStatus | null>(null);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearFeedback, setClearFeedback] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);
  const activeSourceRef = useRef(sourceKey);
  activeSourceRef.current = sourceKey;

  useEffect(() => {
    const controller = new AbortController();
    setStatus(null);
    setStatusUnavailable(false);
    setClearFeedback(null);
    setClearError(null);
    void fetchMediaGalleryStatus(transport, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setStatus(next);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const code =
          err instanceof Error && "status" in err ? err.status : undefined;
        if (code === 404) setStatusUnavailable(true);
      });
    return () => controller.abort();
  }, [transport]);

  // Send only the edited field. The server merges it into the stored value,
  // so a save still in flight for another field is never overwritten with
  // this render's stale copy.
  const save = (mediaGallery: Partial<MediaGallerySettings>) => {
    void updateSettings({ mediaGallery }).catch(() => {
      // The hook keeps the actionable error visible in this pane.
    });
  };

  const handleClearCache = async () => {
    if (clearing) return;
    const requestSourceKey = sourceKey;
    setClearing(true);
    setClearError(null);
    setClearFeedback(null);
    try {
      const [result] = await Promise.all([
        clearMediaGalleryCache(transport),
        mediaThumbCache.clear(requestSourceKey),
      ]);
      if (activeSourceRef.current !== requestSourceKey) return;
      setStatus((previous) =>
        previous
          ? {
              ...previous,
              cache: {
                indexedItems: 0,
                thumbnailCount: 0,
                thumbnailBytes: 0,
              },
            }
          : previous,
      );
      setClearFeedback(
        result.clearedItems > 0 || result.clearedThumbnails > 0
          ? t("mediaGalleryCacheClearedSummary", {
              items: result.clearedItems,
              thumbnails: result.clearedThumbnails,
              size: formatBytes(result.freedBytes),
            })
          : t("mediaGalleryCacheClearedEmpty"),
      );
    } catch (err) {
      if (activeSourceRef.current !== requestSourceKey) return;
      setClearError(
        err instanceof Error ? err.message : t("mediaGalleryCacheClearError"),
      );
    } finally {
      if (activeSourceRef.current === requestSourceKey) setClearing(false);
    }
  };

  const cacheSummary = status
    ? status.cache.indexedItems > 0 || status.cache.thumbnailCount > 0
      ? t("mediaGalleryCacheStats", {
          items: status.cache.indexedItems,
          thumbnails: status.cache.thumbnailCount,
          size: formatBytes(status.cache.thumbnailBytes),
        })
      : t("mediaGalleryCacheEmpty")
    : null;

  return (
    <>
      <SettingsItem
        shared
        as="label"
        id="media-gallery"
        label={t("mediaGallerySettingTitle")}
        description={t("mediaGallerySettingDescription")}
        keywords={[
          "media",
          "gallery",
          "images",
          "videos",
          "backfill",
          "index",
          "sidebar",
        ]}
        valueText={value.enabled ? t("commonOn") : t("commonOff")}
      >
        <Switch
          aria-label={t("mediaGallerySettingTitle")}
          checked={value.enabled}
          onCheckedChange={(enabled) => save({ enabled })}
        />
      </SettingsItem>
      {value.enabled && (
        <SettingsItem
          shared
          id="media-gallery-backfill"
          className={styles.setting}
          label={t("mediaGalleryBackfillTitle")}
          description={t("mediaGalleryBackfillDescription")}
          keywords={["media", "gallery", "backfill", "history", "index"]}
          valueText={
            value.backfill === "recent"
              ? t("mediaGalleryBackfillRecent")
              : t("mediaGalleryBackfillOff")
          }
        >
          <StorageChoices
            label={t("mediaGalleryBackfillTitle")}
            defaultValue="off"
            value={value.backfill}
            options={[
              {
                value: "off",
                label: t("mediaGalleryBackfillOff"),
                description: t("mediaGalleryBackfillOffDescription"),
              },
              {
                value: "recent",
                label: t("mediaGalleryBackfillRecent"),
                description: t("mediaGalleryBackfillRecentDescription"),
              },
            ]}
            onChange={(backfill) => save({ backfill })}
          />
        </SettingsItem>
      )}
      {value.enabled && value.backfill === "recent" && (
        <SettingsItem
          shared
          id="media-gallery-recent-days"
          label={t("mediaGalleryRecentDaysTitle")}
          description={t("mediaGalleryRecentDaysDescription")}
          keywords={["media", "gallery", "backfill", "days", "window"]}
        >
          <RecentDaysInput
            label={t("mediaGalleryRecentDaysTitle")}
            saved={value.recentDays}
            onCommit={(recentDays) => save({ recentDays })}
          />
        </SettingsItem>
      )}
      {value.enabled && status && (
        <SettingsItem
          shared
          as="label"
          id="media-gallery-video-thumbnails"
          label={t("mediaGalleryVideoThumbnailsTitle")}
          description={
            status.ffmpegAvailable
              ? t("mediaGalleryVideoThumbnailsDescription")
              : t("mediaGalleryVideoThumbnailsUnavailable")
          }
          keywords={[
            "media",
            "gallery",
            "video",
            "thumbnails",
            "preview",
            "ffmpeg",
          ]}
          valueText={value.videoThumbnails ? t("commonOn") : t("commonOff")}
        >
          <Switch
            aria-label={t("mediaGalleryVideoThumbnailsTitle")}
            checked={value.videoThumbnails}
            disabled={!status.ffmpegAvailable && !value.videoThumbnails}
            onCheckedChange={(videoThumbnails) => save({ videoThumbnails })}
          />
        </SettingsItem>
      )}
      {!statusUnavailable && (
        <SettingsItem
          id="media-gallery-cache"
          label={t("mediaGalleryCacheTitle")}
          description={t("mediaGalleryCacheDescription")}
          keywords={[
            "media",
            "gallery",
            "cache",
            "thumbnails",
            "index",
            "clear",
            "storage",
          ]}
          after={
            <HideInSettingsSearch>
              {cacheSummary && (
                <p className={styles.cacheStatus}>{cacheSummary}</p>
              )}
              {clearFeedback && (
                <p className={styles.cacheStatus} role="status">
                  {clearFeedback}
                </p>
              )}
              {clearError && <Banner tone="error">{clearError}</Banner>}
            </HideInSettingsSearch>
          }
        >
          <Button
            disabled={clearing}
            onClick={() => {
              void handleClearCache();
            }}
          >
            {clearing
              ? t("mediaGalleryCacheClearing")
              : t("mediaGalleryCacheClear")}
          </Button>
        </SettingsItem>
      )}
    </>
  );
}

function parseRecentDays(text: string): number | undefined {
  const days = Number(text);
  return text.trim() !== "" &&
    Number.isInteger(days) &&
    days >= MIN_MEDIA_GALLERY_RECENT_DAYS &&
    days <= MAX_MEDIA_GALLERY_RECENT_DAYS
    ? days
    : undefined;
}

/**
 * A draft that stays mounted across settings refreshes. A refreshed value
 * replaces the draft only while the reader has no uncommitted edit; Enter or
 * blur commits an edit once, and an invalid one reverts to the saved value.
 */
function RecentDaysInput({
  label,
  saved,
  onCommit,
}: {
  label: string;
  saved: number;
  onCommit: (days: number) => void;
}) {
  const [draft, setDraft] = useState(String(saved));
  const dirty = useRef(false);
  useEffect(() => {
    if (!dirty.current) setDraft(String(saved));
  }, [saved]);
  const commit = () => {
    if (!dirty.current) return;
    dirty.current = false;
    const days = parseRecentDays(draft);
    if (days === undefined) {
      setDraft(String(saved));
      return;
    }
    setDraft(String(days));
    if (days !== saved) onCommit(days);
  };
  return (
    <TextInput
      className={styles.days}
      type="number"
      inputMode="numeric"
      aria-label={label}
      min={MIN_MEDIA_GALLERY_RECENT_DAYS}
      max={MAX_MEDIA_GALLERY_RECENT_DAYS}
      step={1}
      value={draft}
      onChange={(event) => {
        dirty.current = true;
        setDraft(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        commit();
      }}
      onBlur={commit}
    />
  );
}
