import styles from "./AppearanceSettings.module.css";

export const OUTPUT_FONT_CLASSES = {
  system: styles.outputFontOptionSystem,
  "source-serif-4": styles.outputFontOptionSourceSerif4,
  inter: styles.outputFontOptionInter,
  "alegreya-sans": styles.outputFontOptionAlegreyaSans,
  webfont: undefined,
};
export const FIXED_FONT_CLASSES = {
  system: styles.outputFixedFontOptionSystem,
  iosevka: styles.outputFixedFontOptionIosevka,
  "ibm-plex-mono": styles.outputFixedFontOptionIbmPlexMono,
  "fira-mono": styles.outputFixedFontOptionFiraMono,
  webfont: undefined,
};
