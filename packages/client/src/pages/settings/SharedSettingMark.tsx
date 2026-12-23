import { createContext, useContext } from "react";
import { useI18n } from "../../i18n";
import styles from "./SharedSettingMark.module.css";
import { useSettingsSearchScope } from "./SettingsSearchContext";

/**
 * Who a setting reaches beyond this browser. `true`: stored on the server, so
 * a change applies to everyone who uses it. `"default"`: this browser keeps its
 * own choice, and the change also becomes the default for browsers without one.
 * Settings without a mark stay in this browser.
 * Contract: topics/settings-ui-placement.md § Making the nature visible.
 */
export type SettingSharing = boolean | "default";

/** True inside a section whose heading already carries the mark. */
const MarkedOnceContext = createContext(false);
export const SharedMarkedOnceProvider = MarkedOnceContext.Provider;

export function SharedSettingMark({
  sharing = true,
}: {
  sharing?: SettingSharing;
}) {
  const { t } = useI18n();
  if (!sharing) return null;
  const isDefault = sharing === "default";
  return (
    <>
      {/* A real space separates it from the title and vanishes on wrap. */}{" "}
      <span
        className={styles.mark}
        data-setting-shared={isDefault ? "default" : ""}
        title={t(
          isDefault ? "settingsSharedDefaultHint" : "settingsSharedHint",
        )}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
        {t(isDefault ? "settingsSharedDefault" : "settingsShared")}
      </span>
    </>
  );
}

/**
 * A row's own mark. Omitted under a heading that carries it, except in search
 * results, where rows appear away from that heading.
 */
export function SharedRowMark({ sharing }: { sharing?: SettingSharing }) {
  const markedOnce = useContext(MarkedOnceContext);
  const searching = !!useSettingsSearchScope();
  if (markedOnce && !searching) return null;
  return <SharedSettingMark sharing={sharing ?? markedOnce} />;
}
