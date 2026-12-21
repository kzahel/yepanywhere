import type { Ref } from "react";
import { useI18n } from "../i18n";
import type { ImageViewerNavigation } from "./ImageViewer";
import styles from "./LocalMediaModal.module.css";
import { IconButton } from "./ui/Button";

export function MediaModalNavigation({
  imageToolbar,
  navigation,
}: {
  imageToolbar?: Ref<HTMLSpanElement>;
  navigation?: ImageViewerNavigation;
}) {
  const { t } = useI18n();
  if (imageToolbar)
    return <span className={styles.imageToolbarHost} ref={imageToolbar} />;
  if (!navigation) return null;
  return (
    <>
      <IconButton
        label={t("mediaGalleryPrevious")}
        onClick={navigation.onPrevious}
      >
        ←
      </IconButton>
      <span role="status">
        {t("imageViewerGalleryPosition", {
          current: navigation.current,
          count: navigation.count,
        })}
      </span>
      <IconButton label={t("mediaGalleryNext")} onClick={navigation.onNext}>
        →
      </IconButton>
    </>
  );
}
