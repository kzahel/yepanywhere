import rowsStyles from "./SettingsRows.module.css";
import {
  DEFAULT_MEDIA_GALLERY_SETTINGS,
  MAX_MEDIA_GALLERY_RECENT_DAYS,
  MIN_MEDIA_GALLERY_RECENT_DAYS,
  type MediaGallerySettings,
} from "@yep-anywhere/shared/media-gallery";
import { useCallback, useMemo } from "react";
import type { ServerSettings } from "../../api/client";
import { Badge } from "../../components/ui/Badge";
import { Banner } from "../../components/ui/Banner";
import {
  type SegmentedOption,
  SegmentedControl,
} from "../../components/ui/SegmentedControl";
import { TextInput } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import { useServerSettings } from "../../hooks/useServerSettings";
import { useI18n } from "../../i18n";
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
  const projectLocation = settings?.projectDirectoryStorage ?? "app-data";
  const mediaPreservation =
    settings?.toolResultMediaPreservation ?? "on-demand";
  const mediaGallery = settings?.mediaGallery ?? DEFAULT_MEDIA_GALLERY_SETTINGS;

  const undoState = useMemo(
    () =>
      settings ? { projectLocation, mediaPreservation, mediaGallery } : null,
    [mediaGallery, mediaPreservation, projectLocation, settings],
  );
  const restoreUndoState = useCallback(
    (snapshot: NonNullable<typeof undoState>) => {
      void updateSettings({
        projectDirectoryStorage: snapshot.projectLocation,
        toolResultMediaPreservation: snapshot.mediaPreservation,
        mediaGallery: { ...snapshot.mediaGallery },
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

        <MediaGalleryControls
          value={mediaGallery}
          updateSettings={updateSettings}
        />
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
  updateSettings: (updates: Partial<ServerSettings>) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const save = (next: Partial<MediaGallerySettings>) => {
    void updateSettings({ mediaGallery: { ...value, ...next } }).catch(() => {
      // The hook keeps the actionable error visible in this pane.
    });
  };
  return (
    <>
      <SettingsItem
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
          id="media-gallery-recent-days"
          label={t("mediaGalleryRecentDaysTitle")}
          description={t("mediaGalleryRecentDaysDescription")}
          keywords={["media", "gallery", "backfill", "days", "window"]}
        >
          <TextInput
            // Remount on an outside change (Undo, another client) so the
            // uncontrolled draft shows the saved window.
            key={value.recentDays}
            className={styles.days}
            type="number"
            inputMode="numeric"
            aria-label={t("mediaGalleryRecentDaysTitle")}
            min={MIN_MEDIA_GALLERY_RECENT_DAYS}
            max={MAX_MEDIA_GALLERY_RECENT_DAYS}
            step={1}
            defaultValue={value.recentDays}
            onBlur={(event) => {
              const days = Number(event.target.value);
              if (
                event.target.value.trim() !== "" &&
                Number.isInteger(days) &&
                days >= MIN_MEDIA_GALLERY_RECENT_DAYS &&
                days <= MAX_MEDIA_GALLERY_RECENT_DAYS
              ) {
                if (days !== value.recentDays) save({ recentDays: days });
              } else {
                event.target.value = String(value.recentDays);
              }
            }}
          />
        </SettingsItem>
      )}
    </>
  );
}
