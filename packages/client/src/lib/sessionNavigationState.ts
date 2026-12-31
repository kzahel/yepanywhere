import {
  ALL_PERMISSION_MODES,
  ALL_PROVIDERS,
  type PermissionMode,
  type ProviderName,
  normalizeRecapAfterSeconds,
} from "@yep-anywhere/shared";
import { parseAskLocator } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import type { ProjectAppTarget } from "../api/projectApp";
import type { QuestionTarget } from "./asyncQuestions";

export interface InitialSessionStatus {
  owner: "self";
  processId: string;
  permissionMode?: PermissionMode;
  appliedPermissionMode?: PermissionMode;
  modeVersion?: number;
  recapAfterSeconds?: number;
}

export interface SessionNavigationState {
  projectApp?: ProjectAppTarget;
  asyncQuestion?: QuestionTarget;
  initialStatus?: InitialSessionStatus;
  initialTitle?: string;
  initialModel?: string;
  initialProvider?: ProviderName;
  /**
   * Bang-history per-entry actions (topics/bang-commands.md § Top-level
   * history view). Consumed once on arrival at the session page.
   */
  /** Prefill the composer draft with this text (e.g. `!!<command>`) and focus. */
  composerPrefill?: string;
  /** Focus the composer without changing its draft. */
  focusComposer?: boolean;
  /** Scroll the transcript to the row with this `data-render-id`. */
  scrollToRenderId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function isProviderName(value: unknown): value is ProviderName {
  return (
    typeof value === "string" &&
    (ALL_PROVIDERS as readonly string[]).includes(value)
  );
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return (
    typeof value === "string" &&
    (ALL_PERMISSION_MODES as readonly string[]).includes(value)
  );
}

function normalizeModeVersion(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

export function normalizeInitialSessionStatus(
  value: unknown,
): InitialSessionStatus | undefined {
  if (!isRecord(value) || typeof value.processId !== "string") {
    return undefined;
  }

  if (value.owner !== "self" && value.state !== "owned") {
    return undefined;
  }

  const modeVersion = normalizeModeVersion(value.modeVersion);
  return {
    owner: "self",
    processId: value.processId,
    ...(isPermissionMode(value.permissionMode)
      ? { permissionMode: value.permissionMode }
      : {}),
    ...(isPermissionMode(value.appliedPermissionMode)
      ? { appliedPermissionMode: value.appliedPermissionMode }
      : {}),
    ...(modeVersion !== undefined ? { modeVersion } : {}),
    ...(typeof value.recapAfterSeconds === "number" &&
    Number.isFinite(value.recapAfterSeconds)
      ? {
          recapAfterSeconds: normalizeRecapAfterSeconds(
            value.recapAfterSeconds,
          ),
        }
      : {}),
  };
}

/** A question's place in the address, so that a new tab opens on it too. */
export const ASK_PARAM = "ask";

/** `search` names the question where there is no state, as in a new tab. */
export function parseSessionNavigationState(
  value: unknown,
  search = "",
): SessionNavigationState {
  const state = parseNavigationState(value);
  const asked =
    state.asyncQuestion || !search
      ? undefined
      : parseAskLocator(new URLSearchParams(search).get(ASK_PARAM) ?? "");
  return asked ? { ...state, asyncQuestion: asked } : state;
}

function parseNavigationState(value: unknown): SessionNavigationState {
  if (!isRecord(value)) {
    return {};
  }

  const initialStatus = normalizeInitialSessionStatus(value.initialStatus);
  return {
    ...(isRecord(value.projectApp) &&
    (value.projectApp.target === "app" ||
      value.projectApp.target === "artifact")
      ? {
          projectApp: {
            target: value.projectApp.target,
            ...(typeof value.projectApp.artifactId === "string"
              ? { artifactId: value.projectApp.artifactId }
              : {}),
          },
        }
      : {}),
    ...(isRecord(value.asyncQuestion) &&
    typeof value.asyncQuestion.messageId === "string" &&
    typeof value.asyncQuestion.index === "number" &&
    Number.isInteger(value.asyncQuestion.index) &&
    value.asyncQuestion.index >= 0
      ? {
          asyncQuestion: {
            messageId: value.asyncQuestion.messageId,
            index: value.asyncQuestion.index,
            ...(typeof value.asyncQuestion.askFingerprint === "string"
              ? { askFingerprint: value.asyncQuestion.askFingerprint }
              : {}),
            ...(typeof value.asyncQuestion.title === "string"
              ? { title: value.asyncQuestion.title }
              : {}),
            ...(typeof value.asyncQuestion.askedAtMs === "number"
              ? { askedAtMs: value.asyncQuestion.askedAtMs }
              : {}),
          },
        }
      : {}),
    ...(initialStatus ? { initialStatus } : {}),
    ...(typeof value.initialTitle === "string"
      ? { initialTitle: value.initialTitle }
      : {}),
    ...(typeof value.initialModel === "string"
      ? { initialModel: value.initialModel }
      : {}),
    ...(isProviderName(value.initialProvider)
      ? { initialProvider: value.initialProvider }
      : {}),
    ...(typeof value.composerPrefill === "string"
      ? { composerPrefill: value.composerPrefill }
      : {}),
    ...(value.focusComposer === true ? { focusComposer: true } : {}),
    ...(typeof value.scrollToRenderId === "string"
      ? { scrollToRenderId: value.scrollToRenderId }
      : {}),
  };
}

export function createSessionNavigationState(
  state: SessionNavigationState,
): SessionNavigationState {
  return {
    ...(state.projectApp ? { projectApp: state.projectApp } : {}),
    ...(state.asyncQuestion ? { asyncQuestion: state.asyncQuestion } : {}),
    ...(state.initialStatus ? { initialStatus: state.initialStatus } : {}),
    ...(state.initialTitle ? { initialTitle: state.initialTitle } : {}),
    ...(state.initialModel ? { initialModel: state.initialModel } : {}),
    ...(state.initialProvider
      ? { initialProvider: state.initialProvider }
      : {}),
    ...(state.composerPrefill
      ? { composerPrefill: state.composerPrefill }
      : {}),
    ...(state.focusComposer ? { focusComposer: true } : {}),
    ...(state.scrollToRenderId
      ? { scrollToRenderId: state.scrollToRenderId }
      : {}),
  };
}
