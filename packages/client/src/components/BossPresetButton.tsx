import {
  MAX_PROJECT_BOSS_PRESETS,
  type NewSessionDefaults,
  type ProjectBossPreset,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import {
  type MouseEvent,
  type RefObject,
  useState,
  useSyncExternalStore,
} from "react";
import { useNavigate } from "react-router-dom";
import { useToastContext } from "../contexts/ToastContext";
import {
  getAvailableProviders,
  primeProviderCache,
  useProviders,
} from "../hooks/useProviders";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useServerSettings } from "../hooks/useServerSettings";
import { useTextTooltipAttributes } from "../hooks/useTooltipAppearance";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { projectBossLaunchOptions } from "../lib/projectBossLaunch";
import {
  lastBossPreset,
  launchFromPreset,
  presetFromLaunch,
  presetKey,
  presetText,
} from "../lib/projectBossPresets";
import { addToProjectBoss } from "../lib/projectBossQuery";
import { sessionPagePath } from "../lib/sessionPagePath";
import styles from "./BossPresetButton.module.css";
import edgeStyles from "./ComposerEdge.module.css";
import { LaunchModelFields } from "./LaunchModelFields";
import type { NewSessionDelivery } from "./NewSessionQueueOptions";
import { Button, ButtonBase, IconButton } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { Menu, MenuItem, MenuSeparator, useMenuTrigger } from "./ui/Menu";

const NO_PRESETS: readonly ProjectBossPreset[] = [];

/**
 * The boss composer's +: starts a session under the boss with a saved
 * provider, model and effort, taking the composer's draft as its first
 * prompt. A right-click uses the last one again without the menu.
 */
export function BossPresetButton({
  projectId,
  deliveryRef,
}: {
  /** The boss's project, where the session also runs. */
  projectId: string;
  deliveryRef: RefObject<NewSessionDelivery | null>;
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const navigate = useNavigate();
  const basePath = useRemoteBasePath();
  const sourceKey = useClientSummarySourceKey();
  const { settings, updateSettings } = useServerSettings();
  const { version } = useVersion();
  const { providers } = useProviders();
  const menu = useMenuTrigger();
  const [defining, setDefining] = useState(false);
  const lastKey = useSyncExternalStore(
    lastBossPreset.subscribe,
    lastBossPreset.read,
    lastBossPreset.read,
  );
  const presets = settings?.projectBoss?.presets ?? NO_PRESETS;
  const last = presets.find((preset) => presetKey(preset) === lastKey);
  const tooltip = useTextTooltipAttributes(
    last
      ? t("projectBossPresetButtonLast", {
          preset: presetText(last, providers, t),
        })
      : t("projectBossPresetButton"),
  );
  if (
    !settings ||
    !serverHasCapability(version, SERVER_CAPABILITIES.projectBossPresets)
  )
    return null;

  const start = async (preset: ProjectBossPreset) => {
    const text = presetText(preset, providers, t);
    let catalog = providers;
    try {
      catalog = await primeProviderCache(sourceKey);
    } catch {
      // What is on screen decides; the launch reports anything worse.
    }
    const options = projectBossLaunchOptions({
      launch: {
        ...launchFromPreset(preset),
        permissionMode: settings.projectBoss?.workers?.permissionMode,
      },
      defaults: settings.newSessionDefaults,
      providers: catalog,
      version,
    });
    if (!options) {
      showToast(t("projectBossPresetUnavailable", { preset: text }), "error");
      return;
    }
    const sent = deliveryRef.current?.({
      projectId,
      provider: preset.provider,
      model: options.model,
      delivery: "now",
      underBoss: {
        options,
        onStarted: async (sessionId) => {
          const open = {
            label: t("projectBossPresetOpen"),
            onClick: () =>
              void navigate(sessionPagePath(basePath, projectId, sessionId)),
          };
          try {
            await addToProjectBoss(sourceKey, sessionId, projectId);
            showToast(
              t("projectBossPresetStarted", { preset: text }),
              "success",
              open,
            );
          } catch (error) {
            showToast(
              t("projectBossPresetNotAdded", {
                message: error instanceof Error ? error.message : String(error),
              }),
              "error",
              open,
            );
          }
        },
      },
    });
    if (sent) lastBossPreset.set(presetKey(preset));
    else showToast(t("projectBossPresetNoPrompt"), "info");
  };

  const save = async (next: readonly ProjectBossPreset[]) => {
    try {
      await updateSettings({ projectBoss: { presets: [...next] } });
      return true;
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
      return false;
    }
  };

  return (
    <>
      <ButtonBase
        {...menu.triggerProps}
        {...tooltip}
        className={`${edgeStyles.button} ${styles.add}`}
        aria-label={t("projectBossPresetButton")}
        data-boss-preset-button
        // The draft keeps its caret, and a phone its keyboard.
        onPointerDown={(event) => event.preventDefault()}
        onContextMenu={(event: MouseEvent) => {
          event.preventDefault();
          if (last) {
            menu.close();
            void start(last);
          } else menu.setOpen(true);
        }}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
      </ButtonBase>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        placement="top-start"
        aria-label={t("projectBossPresetMenu")}
      >
        {presets.map((preset) => (
          <MenuItem
            key={presetKey(preset)}
            shortcut={preset === last ? t("projectBossPresetLast") : undefined}
            onSelect={() => void start(preset)}
          >
            {presetText(preset, providers, t)}
          </MenuItem>
        ))}
        {presets.length > 0 && <MenuSeparator />}
        <MenuItem
          onSelect={() => setDefining(true)}
          aria-label={t("projectBossPresetDefine")}
          tooltip={t("projectBossPresetDefine")}
        >
          …
        </MenuItem>
      </Menu>
      {defining && (
        <PresetDialog
          presets={presets}
          initial={
            last ??
            presets.at(-1) ?? {
              provider:
                settings.projectBoss?.workers?.provider ??
                settings.newSessionDefaults?.provider ??
                getAvailableProviders(providers)[0]?.name ??
                "claude",
            }
          }
          save={save}
          start={(preset) => void start(preset)}
          onClose={() => setDefining(false)}
        />
      )}
    </>
  );
}

function PresetDialog({
  presets,
  initial,
  save,
  start,
  onClose,
}: {
  presets: readonly ProjectBossPreset[];
  initial: ProjectBossPreset;
  save: (presets: readonly ProjectBossPreset[]) => Promise<boolean>;
  start: (preset: ProjectBossPreset) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { providers } = useProviders();
  const [launch, setLaunch] = useState<NewSessionDefaults | undefined>(() =>
    launchFromPreset(initial),
  );
  const [saving, setSaving] = useState(false);
  const change = async (next: readonly ProjectBossPreset[]) => {
    setSaving(true);
    const saved = await save(next);
    setSaving(false);
    return saved;
  };
  const chosen = presetFromLaunch(launch);
  const known = presets.some(
    (preset) => chosen && presetKey(preset) === presetKey(chosen),
  );
  const full = !known && presets.length >= MAX_PROJECT_BOSS_PRESETS;
  const finish = async (thenStart: boolean) => {
    if (!chosen) return;
    if (!known && !(await change([...presets, chosen]))) return;
    onClose();
    if (thenStart) start(chosen);
  };
  return (
    <Dialog
      title={t("projectBossPresetDefine")}
      description={t("projectBossPresetDescription")}
      onClose={onClose}
      footer={
        <>
          <Button
            disabled={known || full}
            busy={saving}
            onClick={() => void finish(false)}
          >
            {t("projectBossPresetSave")}
          </Button>
          <Button
            variant="primary"
            disabled={full}
            busy={saving}
            onClick={() => void finish(true)}
          >
            {t("projectBossPresetStart")}
          </Button>
        </>
      }
    >
      <div className={styles.fields}>
        <LaunchModelFields launch={launch} onChange={setLaunch} />
      </div>
      {presets.length > 0 && (
        <ul className={styles.presets} aria-label={t("projectBossPresetMenu")}>
          {presets.map((preset) => {
            const text = presetText(preset, providers, t);
            return (
              <li key={presetKey(preset)}>
                <span>{text}</span>
                <IconButton
                  label={t("projectBossPresetRemove", { preset: text })}
                  size="small"
                  disabled={saving}
                  onClick={() =>
                    void change(presets.filter((kept) => kept !== preset))
                  }
                >
                  ×
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
