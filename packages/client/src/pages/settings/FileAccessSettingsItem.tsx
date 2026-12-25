import rowsStyles from "./SettingsRows.module.css";
import type { FileAccessInfo } from "../../api/fileAccess";
import { Badge } from "../../components/ui/Badge";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import { Textarea } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import { useI18n } from "../../i18n";
import { type FileAccessForm, isWholeDiskPath } from "./fileAccessForm";
import { SettingsItem } from "./SettingsItem";
import styles from "./LocalAccessSettings.module.css";

/** Which folders the file viewer may read; each switch saves at once. */
export function FileAccessSettingsItem({
  form,
  info,
  customChanged,
  saving,
  error,
  wholeDiskWarningId,
  onPatch,
  onCustomTextChange,
  onSaveCustom,
}: {
  form: FileAccessForm;
  /** Null until read, or when this server cannot report it. */
  info: FileAccessInfo | null;
  /** The typed folder list differs from the server's. */
  customChanged: boolean;
  saving: boolean;
  error: string | null;
  wholeDiskWarningId: string;
  onPatch: (patch: Partial<FileAccessForm>) => void;
  onCustomTextChange: (customText: string) => void;
  onSaveCustom: () => void;
}) {
  const { t } = useI18n();
  const hasWholeDiskPath = form.customText
    .split("\n")
    .some((line) => isWholeDiskPath(line));

  return (
    <SettingsItem
      shared
      label={t("fileAccessTitle")}
      description={t("fileAccessDescription")}
      keywords={[
        t("fileAccessAllowedFoldersTitle"),
        t("fileAccessProjects"),
        t("fileAccessProjectsDescription"),
        t("fileAccessUploads"),
        t("fileAccessTemp"),
        t("fileAccessHome"),
        t("fileAccessHomeDescription"),
        t("fileAccessCustomTitle"),
        t("fileAccessCustomDescription"),
      ]}
      layout="custom"
      className={styles.panel}
      containerProps={{
        role: "group",
        "aria-labelledby": "file-access-settings-title",
        "aria-describedby": "file-access-settings-description",
      }}
    >
      <div className={styles.header}>
        <strong id="file-access-settings-title">{t("fileAccessTitle")}</strong>
        <p id="file-access-settings-description">
          {t("fileAccessDescription")}
        </p>
      </div>

      {info?.envPinned ? (
        <div className={styles.list}>
          <div
            className={`${styles.fileAccessSettingRow} ${styles.fileAccessSettingRowReadonly}`}
          >
            <div className={rowsStyles.itemInfo} data-settings-info>
              <strong>{t("fileAccessAllowedFoldersTitle")}</strong>
              <p>{t("fileAccessEnvPinnedHint")}</p>
            </div>
            <span>
              {info.envPaths.length > 0
                ? info.envPaths.join(", ")
                : t("fileAccessNone")}{" "}
              <span className={rowsStyles.hint}>
                {t("fileAccessSetViaEnv")}
              </span>
            </span>
          </div>
        </div>
      ) : (
        <>
          <div className={styles.list}>
            <div className={styles.fileAccessSettingRow}>
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("fileAccessProjects")}</strong>
                <p>{t("fileAccessProjectsDescription")}</p>
              </div>
              <Switch
                aria-label={t("fileAccessProjects")}
                checked={form.projects}
                onCheckedChange={(checked) => onPatch({ projects: checked })}
              />
            </div>
            <div className={styles.fileAccessSettingRow}>
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("fileAccessUploads")}</strong>
              </div>
              <Switch
                aria-label={t("fileAccessUploads")}
                checked={form.uploads}
                onCheckedChange={(checked) => onPatch({ uploads: checked })}
              />
            </div>
            <div className={styles.fileAccessSettingRow}>
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("fileAccessTemp")}</strong>
                {info && info.tempPaths.length > 0 && (
                  <p className={rowsStyles.hint}>{info.tempPaths.join(", ")}</p>
                )}
              </div>
              <Switch
                aria-label={t("fileAccessTemp")}
                checked={form.temp}
                onCheckedChange={(checked) => onPatch({ temp: checked })}
              />
            </div>
            <div className={styles.fileAccessSettingRow}>
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("fileAccessHome")}</strong>
                <p>{t("fileAccessHomeDescription")}</p>
              </div>
              {form.home && (
                <Badge tone="warning">{t("fileAccessHomeCaution")}</Badge>
              )}
              <Switch
                aria-label={t("fileAccessHome")}
                checked={form.home}
                onCheckedChange={(checked) => onPatch({ home: checked })}
              />
            </div>
            <div
              className={`${styles.fileAccessSettingRow} ${styles.fileAccessSettingRowField}`}
            >
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("fileAccessCustomTitle")}</strong>
                <p>{t("fileAccessCustomDescription")}</p>
              </div>
              <div className={styles.customFoldersControls}>
                <Textarea
                  className={styles.customFoldersInput}
                  rows={3}
                  aria-label={t("fileAccessCustomTitle")}
                  aria-describedby={
                    hasWholeDiskPath ? wholeDiskWarningId : undefined
                  }
                  value={form.customText}
                  placeholder={t("fileAccessCustomPlaceholder")}
                  onChange={(e) => onCustomTextChange(e.target.value)}
                  onBlur={() => {
                    if (customChanged) onSaveCustom();
                  }}
                />
                <Button
                  variant="primary"
                  className={styles.customFoldersButton}
                  disabled={!customChanged || saving}
                  onClick={onSaveCustom}
                >
                  {saving && customChanged
                    ? t("fileAccessCustomSaving")
                    : customChanged
                      ? t("fileAccessCustomSave")
                      : t("fileAccessCustomSaved")}
                </Button>
              </div>
            </div>
          </div>
          {error && <Banner tone="error">{error}</Banner>}
          {hasWholeDiskPath && (
            <Banner id={wholeDiskWarningId} tone="warning" role="none" compact>
              {t("fileAccessWholeDiskWarning")}
            </Banner>
          )}
        </>
      )}
    </SettingsItem>
  );
}
