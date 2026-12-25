import type { FileAccessSettings } from "../../api/fileAccess";

/** File-access form state — `custom` is edited as newline-separated text. */
export interface FileAccessForm {
  projects: boolean;
  uploads: boolean;
  temp: boolean;
  home: boolean;
  customText: string;
}

export function settingsToFileAccessForm(
  fa: FileAccessSettings,
): FileAccessForm {
  return {
    projects: fa.projects,
    uploads: fa.uploads,
    temp: fa.temp,
    home: fa.home,
    customText: fa.custom.join("\n"),
  };
}

export function fileAccessFormToSettings(
  form: FileAccessForm,
): FileAccessSettings {
  return {
    projects: form.projects,
    uploads: form.uploads,
    temp: form.temp,
    home: form.home,
    custom: form.customText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  };
}

export function fileAccessEquals(
  a: FileAccessSettings,
  b: FileAccessSettings,
): boolean {
  return (
    a.projects === b.projects &&
    a.uploads === b.uploads &&
    a.temp === b.temp &&
    a.home === b.home &&
    a.custom.length === b.custom.length &&
    a.custom.every((value, index) => value === b.custom[index])
  );
}

export function cloneFileAccessSettings(
  settings: FileAccessSettings,
): FileAccessSettings {
  return { ...settings, custom: [...settings.custom] };
}

/** A custom line that grants whole-disk read, so the UI can flag it. */
export function isWholeDiskPath(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "/" || /^[A-Za-z]:[\\/]?$/.test(trimmed);
}

export function customFoldersDiffer(
  a: FileAccessSettings,
  b: FileAccessSettings,
): boolean {
  return (
    a.custom.length !== b.custom.length ||
    a.custom.some((value, index) => value !== b.custom[index])
  );
}
