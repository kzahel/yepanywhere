import type { MessageKey } from "../i18n";
import type { DiffViewMode } from "../lib/diffSideBySide";

export function ContextModeIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
      {expanded ? (
        <>
          <path d="m8 7 4-4 4 4" />
          <path d="m8 17 4 4 4-4" />
        </>
      ) : (
        <>
          <path d="m8 3 4 4 4-4" />
          <path d="m8 21 4-4 4 4" />
        </>
      )}
    </svg>
  );
}

export function RemovedLinesIcon({ hidden }: { hidden: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 7h14M5 12h14M5 17h14" />
      {hidden && <path d="M4 4l16 16" />}
    </svg>
  );
}

export function MarkdownModeIcon({ showDiff }: { showDiff: boolean }) {
  return showDiff ? (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m8 9-4 3 4 3M16 9l4 3-4 3M14 5l-4 14" />
    </svg>
  ) : (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  );
}

export function DiffViewModeIcon({ mode }: { mode: DiffViewMode }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      {mode === "side-by-side" ? (
        <>
          <path d="M3 7h7M14 7h7" />
          <path d="M3 12h7M14 12h7" />
          <path d="M3 17h7M14 17h7" />
        </>
      ) : (
        <>
          <path d="M4 7h16M4 12h16M4 17h16" />
          {mode === "auto" && <path d="M5 4h4M5 4v3M19 20h-4M19 20v-3" />}
        </>
      )}
    </svg>
  );
}

export function diffViewModeLabelKey(mode: DiffViewMode): MessageKey {
  switch (mode) {
    case "unified":
      return "diffViewModeUnified";
    case "side-by-side":
      return "diffViewModeSideBySide";
    default:
      return "diffViewModeAuto";
  }
}
