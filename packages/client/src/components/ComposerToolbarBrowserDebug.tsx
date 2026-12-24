import { type CSSProperties, lazy, Suspense } from "react";
import type { useI18n } from "../i18n";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";
import type { ToolbarControlMarker } from "./composerToolbarPlacement";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

const BrowserDebugToolbarButton = lazy(() =>
  import("./BrowserDebugToolbarButton").then((module) => ({
    default: module.BrowserDebugToolbarButton,
  })),
);

export interface ToolbarBrowserDebugControl {
  active: boolean;
  connected: boolean;
  enabling?: boolean;
  remainingFraction: number;
  performanceLabel?: string | null;
  title: string;
  onToggle: () => void;
  onReactivate: () => void;
  onReload: () => void;
}

function BrowserDebugBugIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m8 2 1.9 1.9" />
      <path d="M14.1 3.9 16 2" />
      <path d="M9 7.1V6a3 3 0 0 1 6 0v1.1" />
      <rect width="12" height="13" x="6" y="7" rx="5" />
      <path d="M3 13h3M18 13h3M4 7.5l2.4 1.2M17.6 8.7 20 7.5M4 18.5l2.4-1.2M17.6 17.3l2.4 1.2M12 12v8" />
    </svg>
  );
}

function BrowserDebugLeaseIcon({
  active,
  remainingFraction,
  performanceLabel,
}: {
  active: boolean;
  remainingFraction: number;
  performanceLabel?: string | null;
}) {
  if (!active) return <BrowserDebugBugIcon />;
  return (
    <>
      <span
        className={toolbarModuleStyles.browserDebugCountdown}
        style={
          {
            "--browser-debug-remaining": remainingFraction,
          } as CSSProperties
        }
        aria-hidden="true"
      >
        <span className={toolbarModuleStyles.browserDebugWarning}>!</span>
      </span>
      {performanceLabel ? (
        <span
          className={toolbarModuleStyles.browserDebugPerformance}
          aria-hidden="true"
        >
          {performanceLabel}
        </span>
      ) : null}
    </>
  );
}

export function LazyBrowserDebugToolbarButton({
  t,
  control,
  className,
  menuItem = false,
  dataAttributes,
}: {
  t: ToolbarTranslate;
  control: ToolbarBrowserDebugControl;
  className: string;
  menuItem?: boolean;
  dataAttributes?: ToolbarControlMarker;
}) {
  const icon = (
    <BrowserDebugLeaseIcon
      active={control.active}
      remainingFraction={control.remainingFraction}
      performanceLabel={control.performanceLabel}
    />
  );
  const ariaProps = menuItem
    ? ({ role: "menuitemcheckbox", "aria-checked": control.active } as const)
    : ({ "aria-pressed": control.active } as const);
  const fallback = (
    <button
      type="button"
      className={className}
      {...dataAttributes}
      onClick={control.onToggle}
      title={control.title}
      aria-label={control.title}
      {...ariaProps}
      disabled={control.enabling}
    >
      {icon}
    </button>
  );

  return (
    <Suspense fallback={fallback}>
      <BrowserDebugToolbarButton
        t={t}
        active={control.active}
        connected={control.connected}
        disabled={control.enabling}
        className={className}
        title={control.title}
        menuItem={menuItem}
        onToggle={control.onToggle}
        onReactivate={control.onReactivate}
        onReload={control.onReload}
        dataAttributes={dataAttributes}
      >
        {icon}
      </BrowserDebugToolbarButton>
    </Suspense>
  );
}
