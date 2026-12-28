import rowsStyles from "./SettingsRows.module.css";
/**
 * Editor for the configured model-serving endpoints ("gateway services").
 *
 * One entry per endpoint: where it listens, optionally how to start and stop
 * it, what its models can hold, and which harness narrowings apply to launches
 * routed through it. The entry marked default is the one Claude Gateway falls
 * back to, and the one older clients see through the single-gateway settings.
 */

import {
  DEFAULT_GATEWAY_AUTO_STOP_SECONDS,
  DEFAULT_GATEWAY_SERVICE_CODEX_WIRE_API,
  EFFORT_LEVEL_ORDER,
  MAX_GATEWAY_SERVICES,
  MAX_GATEWAY_SERVICE_API_KEY_LENGTH,
  MAX_GATEWAY_SERVICE_COMMAND_LENGTH,
  MAX_GATEWAY_SERVICE_LABEL_LENGTH,
  MAX_GATEWAY_SERVICE_SHORT_NAME_LENGTH,
  SERVER_CAPABILITIES,
  gatewayServiceCliInvocations,
  isEffortLevel,
  isLoopbackGatewayUrl,
  normalizeGatewayServiceUrl,
  serverHasCapability,
  type EffortLevel,
  type GatewayService,
} from "@yep-anywhere/shared";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../api/client";
import type { ServerSettings } from "../../api/serverSettingsClient";
import { Button, IconButton } from "../../components/ui/Button";
import { Checkbox, Radio } from "../../components/ui/Checkbox";
import { Field, Select, TextInput } from "../../components/ui/Field";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Switch } from "../../components/ui/Switch";
import { useI18n } from "../../i18n";
import { useServerSettings } from "../../hooks/useServerSettings";
import { useVersion } from "../../hooks/useVersion";
import styles from "./GatewayServicesSettings.module.css";
import {
  createDraftEntry,
  draftDefaultId,
  draftServices,
  gatewayServicesPayload,
  keySavedServices,
  mergeSavedServices,
  sameServices,
  type DraftEntry,
  type SavedServices,
  type ServicesDraft,
} from "./gatewayServicesDraft";
import { SettingsDocLink } from "./SettingsDocLink";

const EXAMPLE_URL = "http://127.0.0.1:8001";
const MAX_SERVICE_ID_LENGTH = 32;

function normalizeServiceIdInput(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/gu, "-")
    .slice(0, MAX_SERVICE_ID_LENGTH);
}

/** A slug derived from a URL's host and port, unique within the draft list. */
function suggestServiceId(url: string, taken: ReadonlySet<string>): string {
  let base = "service";
  try {
    const parsed = new URL(url);
    base = `${parsed.hostname}-${parsed.port || parsed.protocol.replace(":", "")}`;
  } catch {
    // Keep the generic base; the user can rename the entry.
  }
  base =
    base
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "service";
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * A new entry, with no endpoint until the user enters one.
 *
 * It is not saved until then (see `unsavedAdditions` below), so its defaults
 * cannot reach the providers as an endpoint nobody chose.
 */
function newService(taken: ReadonlySet<string>): GatewayService {
  return {
    id: suggestServiceId("", taken),
    label: "",
    shortName: "",
    url: "",
    enabled: true,
    autoStop: false,
    autoStopAfterSeconds: DEFAULT_GATEWAY_AUTO_STOP_SECONDS,
    // New services default into CodexOSS use: a freshly added endpoint is
    // usually the reason someone turns the provider on at all, and without an
    // allowed service CodexOSS falls back to requiring a local Ollama.
    codexEnabled: true,
    codexWireApi: DEFAULT_GATEWAY_SERVICE_CODEX_WIRE_API,
  };
}

/**
 * Adding or removing one effort level, with the default kept consistent.
 *
 * An empty list is stored as no list at all — "this endpoint states nothing",
 * which is what restores the advertised or built-in levels — and a default that
 * is no longer listed goes with it rather than becoming unreachable state.
 */
function toggledEffortLevel(
  service: GatewayService,
  level: EffortLevel,
  { checked }: { checked: boolean },
): Partial<GatewayService> {
  const levels = EFFORT_LEVEL_ORDER.filter((candidate) =>
    candidate === level
      ? checked
      : (service.effortLevels?.includes(candidate) ?? false),
  );
  const keepsDefault =
    service.defaultEffortLevel !== undefined &&
    levels.includes(service.defaultEffortLevel);
  return {
    effortLevels: levels.length ? levels : undefined,
    ...(keepsDefault ? {} : { defaultEffortLevel: undefined }),
  };
}

/** An optional positive integer field, kept as text while being typed. */
function numberFieldValue(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

function parseNumberField(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

type OverrideValue = "inherit" | "on" | "off";

function overrideValue(value: boolean | undefined): OverrideValue {
  return value === undefined ? "inherit" : value ? "on" : "off";
}

/** What one endpoint answered when asked which efforts it accepts. */
type EffortDetection =
  | { state: "asking" }
  | { state: "answered"; levels: EffortLevel[]; modelId: string }
  | { state: "silent"; reason: EffortDetectionFailure };

type EffortDetectionFailure = "unreachable" | "no-models" | "undescribed";

const EFFORT_DETECTION_FAILURE_MESSAGES = {
  unreachable: "providersGatewayServiceEffortDetectUnreachable",
  "no-models": "providersGatewayServiceEffortDetectNoModels",
  undescribed: "providersGatewayServiceEffortDetectUndescribed",
} as const;

export function GatewayServicesSettings({
  reloadProviders,
}: {
  reloadProviders: () => Promise<void>;
}) {
  const { t } = useI18n();
  const exportHintId = useId();
  const effortDetectionHintId = useId();
  const { settings, updateSetting, updateSettings } = useServerSettings();
  const { version } = useVersion();
  // Older servers keep the services list but drop these fields from it.
  const supportsApiKey = serverHasCapability(
    version,
    SERVER_CAPABILITIES.gatewayServiceApiKey,
  );
  const supportsVisionChoice = serverHasCapability(
    version,
    SERVER_CAPABILITIES.gatewayServiceSupportsVision,
  );
  const exportEnabled = settings?.gatewayServiceExportEnabled ?? false;
  const exportPaths = settings?.gatewayServiceExportPaths;
  const savedServices = useMemo(
    () => settings?.gatewayServices ?? [],
    [settings?.gatewayServices],
  );
  const savedDefaultId = settings?.defaultGatewayServiceId;
  const [currentDraft, setDraft] = useState<ServicesDraft>(() =>
    keySavedServices({ services: savedServices, defaultId: savedDefaultId }),
  );
  const [isSaving, setIsSaving] = useState(false);
  const effortDetectionEnabled =
    settings?.gatewayServiceEffortDetection ?? true;
  /** The last detection answer per entry key, shown next to its button. */
  const [detections, setDetections] = useState<
    Record<string, EffortDetection | undefined>
  >({});

  /**
   * The draft as it stands right now, for the handlers that save it.
   *
   * There is no Save button to read the finished draft off the screen, so a
   * blur or a toggle saves whatever is current at that instant. React state is
   * a render behind inside the same handler that changed it, which would make a
   * toggle save the value it just replaced.
   */
  const draft = useRef<ServicesDraft>(currentDraft);
  draft.current = currentDraft;
  /** The latest saved list, which a save compares against to skip no-ops. */
  const saved = useRef<SavedServices>({
    services: savedServices,
    defaultId: savedDefaultId,
  });
  /** What the draft last agreed with; see `mergeSavedServices`. */
  const base = useRef<ServicesDraft>(currentDraft);
  /** The running save loop, which later requests join rather than overlap. */
  const saving = useRef<Promise<void> | null>(null);
  const saveAgain = useRef(false);
  /** A saved list that changed after a save's own answer, for when it ends. */
  const savedWhileSaving = useRef<SavedServices | null>(null);
  /**
   * Entries actually sent in a save whose response did not return (network drop
   * or error), eligible for lost-response key matching on the next saved list.
   */
  const unconfirmedSent = useRef<readonly DraftEntry[]>([]);
  /** Latest effort-detection request sequence per entry key. */
  const detectionRequestSeq = useRef(0);
  const detectionRequestIds = useRef(new Map<string, number>());
  /**
   * Caret/selection to restore synchronously after React rewrites a normalized
   * service id back into the focused input.
   */
  const pendingIdSelection = useRef<{
    input: HTMLInputElement;
    value: string;
    start: number;
    end: number;
    direction: HTMLInputElement["selectionDirection"];
  } | null>(null);
  /**
   * Added entries whose endpoint has not been entered yet, each mapped to
   * whether its id is still the suggested one.
   *
   * Saves leave them out: an added entry is enabled for both providers, so
   * saving it before it names an endpoint would reconfigure the providers and
   * probe an address nobody chose. Keyed by entry object, which every draft
   * edit carries forward, so renaming another entry cannot alias one.
   */
  const unsavedAdditions = useRef(new WeakMap<GatewayService, boolean>());
  /**
   * The normalized URL each edited entry's API key belongs to, or null while
   * the key was typed before any usable URL. An entry not edited since it was
   * saved is absent: its key belongs to the URL beside it.
   *
   * A key must not follow its entry to another server, but the URL passes
   * through other addresses while it is typed. So the key is withheld from
   * everything sent until the two agree, and removed once the field is left.
   */
  const apiKeyUrls = useRef(new WeakMap<GatewayService, string | null>());
  /** An entry's key as it may be sent: trimmed, and only to its own URL. */
  const sendableApiKey = useCallback((service: GatewayService) => {
    const owner = apiKeyUrls.current.get(service);
    return owner && owner !== normalizeGatewayServiceUrl(service.url)
      ? undefined
      : service.apiKey?.trim() || undefined;
  }, []);
  const publishableEntries = useCallback(
    (list: readonly DraftEntry[]) =>
      list
        .filter(({ service }) => !unsavedAdditions.current.has(service))
        .map((entry): DraftEntry => {
          const { key, service } = entry;
          const apiKey = sendableApiKey(service);
          return apiKey === service.apiKey
            ? entry
            : { key, service: { ...service, apiKey } };
        }),
    [sendableApiKey],
  );

  /** Take a saved list into the draft without replacing anything typed. */
  const reconcileDraft = useCallback((next: SavedServices) => {
    saved.current = next;
    const merged = mergeSavedServices(
      draft.current,
      base.current,
      next,
      unconfirmedSent.current,
    );
    base.current = merged.base;
    draft.current = merged.draft;
    setDraft(merged.draft);
  }, []);

  useEffect(() => {
    const next = { services: savedServices, defaultId: savedDefaultId };
    // While a save is in flight its own answer is the one to reconcile with;
    // a settings change landing meanwhile may predate what it sent, so it
    // waits for the save to end and is dropped if the answer comes first.
    if (saving.current !== null) {
      savedWhileSaving.current = next;
      return;
    }
    reconcileDraft(next);
  }, [reconcileDraft, savedDefaultId, savedServices]);

  useLayoutEffect(() => {
    const pending = pendingIdSelection.current;
    if (!pending) return;
    pendingIdSelection.current = null;
    if (
      pending.input.isConnected &&
      document.activeElement === pending.input &&
      pending.input.value === pending.value
    ) {
      pending.input.setSelectionRange(
        pending.start,
        pending.end,
        pending.direction ?? undefined,
      );
    }
  });

  const hasChanges =
    !sameServices(draftServices(currentDraft), savedServices) ||
    draftDefaultId(currentDraft) !== savedDefaultId;

  /**
   * Write the current draft, on blur or on a toggle.
   *
   * Every field saves itself, so the list is never left holding a change the
   * user believes is configured. Saving an unchanged draft is skipped rather
   * than sent, since a blur that changed nothing should not restart the
   * providers. Saves never overlap: a request made while one is running
   * waits for it and then sends the draft as it stands by then.
   */
  const save = useCallback((): Promise<void> => {
    /** The draft as a save would send it, or undefined when it matches. */
    const unsentDraft = (): ServicesDraft | undefined => {
      const sent = {
        ...draft.current,
        entries: publishableEntries(draft.current.entries),
      };
      return sameServices(draftServices(sent), saved.current.services) &&
        draftDefaultId(sent) === saved.current.defaultId
        ? undefined
        : sent;
    };
    if (saving.current !== null) {
      saveAgain.current = true;
      return saving.current;
    }
    // Settled here rather than inside the loop, which releases only after a
    // few microtasks: a request landing in between would be counted as joining
    // a save that has already finished, and never sent.
    if (!unsentDraft()) return Promise.resolve();
    const run = async () => {
      do {
        saveAgain.current = false;
        const sent = unsentDraft();
        if (!sent) continue;
        const unsentBase = base.current;
        base.current = sent;
        setIsSaving(true);
        let accepted: ServerSettings;
        try {
          accepted = await updateSettings({
            gatewayServices: gatewayServicesPayload(draftServices(sent)),
            defaultGatewayServiceId:
              draftDefaultId(sent) ?? sent.entries[0]?.service.id,
          });
        } catch {
          // Error handled by useServerSettings. Nothing was confirmed saved, so
          // the draft still differs from the saved list where it did before,
          // while sent entries remain eligible for lost-response matching.
          base.current = unsentBase;
          unconfirmedSent.current = sent.entries;
          continue;
        }
        unconfirmedSent.current = [];
        savedWhileSaving.current = null;
        reconcileDraft({
          services: accepted.gatewayServices ?? [],
          defaultId: accepted.defaultGatewayServiceId,
        });
        // The save is done; reloading providers can take many seconds more.
        setIsSaving(false);
        try {
          await reloadProviders();
        } catch {
          // useProviders records a failed reload in its own error state.
        }
      } while (saveAgain.current);
    };
    const running = run().finally(() => {
      saving.current = null;
      setIsSaving(false);
      const missed = savedWhileSaving.current;
      savedWhileSaving.current = null;
      if (missed) reconcileDraft(missed);
    });
    saving.current = running;
    return running;
  }, [publishableEntries, reconcileDraft, reloadProviders, updateSettings]);

  const updateService = useCallback(
    (
      key: string,
      changes: Partial<GatewayService>,
      options?: { save?: boolean },
    ) => {
      const entries = draft.current.entries.map((entry): DraftEntry => {
        if (entry.key !== key) return entry;
        const { service } = entry;
        const changed = { ...service, ...changes };
        const keepsSuggestedId = unsavedAdditions.current.get(service);
        if (keepsSuggestedId !== undefined) {
          unsavedAdditions.current.set(
            changed,
            keepsSuggestedId && changes.id === undefined,
          );
        }
        // A key just typed is meant for the URL shown beside it.
        const keyUrl =
          "apiKey" in changes || !apiKeyUrls.current.has(service)
            ? normalizeGatewayServiceUrl(service.url)
            : apiKeyUrls.current.get(service)!;
        apiKeyUrls.current.set(changed, keyUrl);
        return { key, service: changed };
      });
      draft.current = { ...draft.current, entries };
      setDraft(draft.current);
      if (options?.save) void save();
    },
    [save],
  );

  const changeServiceId = useCallback(
    (key: string, input: HTMLInputElement) => {
      const raw = input.value;
      const normalized = normalizeServiceIdInput(raw);
      if (
        raw !== normalized &&
        input.selectionStart !== null &&
        input.selectionEnd !== null
      ) {
        const start = Math.min(
          normalizeServiceIdInput(raw.slice(0, input.selectionStart)).length,
          normalized.length,
        );
        const end = Math.min(
          normalizeServiceIdInput(raw.slice(0, input.selectionEnd)).length,
          normalized.length,
        );
        pendingIdSelection.current = {
          input,
          value: normalized,
          start,
          end,
          direction: input.selectionDirection,
        };
      } else {
        pendingIdSelection.current = null;
      }
      updateService(key, { id: normalized });
    },
    [updateService],
  );

  /**
   * Save on leaving an endpoint field, which is what admits an added entry.
   *
   * An added entry joins the saved list once it holds a usable endpoint, taking
   * an id derived from it unless the user has already named the entry. A key
   * entered for another endpoint is removed, visibly, so the user can tell that
   * this one needs its own.
   */
  const leaveEndpointField = useCallback(
    (key: string) => {
      const currentService = () =>
        draft.current.entries.find((entry) => entry.key === key)?.service;
      const edited = currentService();
      const url = edited && normalizeGatewayServiceUrl(edited.url);
      // An unusable URL cannot be saved; correcting it may bring the key back.
      if (edited?.apiKey && url) {
        const owner = apiKeyUrls.current.get(edited);
        if (owner === null) apiKeyUrls.current.set(edited, url);
        else if (owner !== undefined && owner !== url)
          updateService(key, { apiKey: undefined });
      }
      const service = currentService();
      const keepsSuggestedId = service && unsavedAdditions.current.get(service);
      if (service && keepsSuggestedId !== undefined && url) {
        unsavedAdditions.current.delete(service);
        if (keepsSuggestedId) {
          const taken = new Set(
            draft.current.entries
              .filter((other) => other.key !== key)
              .map((other) => other.service.id),
          );
          updateService(key, { id: suggestServiceId(url, taken) });
        }
      }
      void save();
    },
    [save, updateService],
  );

  /** Replace the whole list — adding, removing, or reordering — and save it. */
  const replaceEntries = useCallback(
    (entries: readonly DraftEntry[]) => {
      draft.current = { ...draft.current, entries };
      setDraft(draft.current);
      void save();
    },
    [save],
  );

  const chooseDefault = useCallback(
    (key: string) => {
      draft.current = { ...draft.current, defaultKey: key };
      setDraft(draft.current);
      void save();
    },
    [save],
  );

  /**
   * Move one entry within the list.
   *
   * This order is what the model pickers show, so it is worth being able to
   * set: a deliberately configured local endpoint should be able to lead
   * without having to become the default service, which means something else.
   */
  const moveService = useCallback(
    (index: number, delta: number) => {
      const current = draft.current.entries;
      const target = index + delta;
      if (target < 0 || target >= current.length) return;
      const next = [...current];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      replaceEntries(next);
    },
    [replaceEntries],
  );

  /**
   * Ask one endpoint what it accepts and tick what it answers.
   *
   * The answer lands in the draft entry as ordinary configuration rather than
   * being applied invisibly, so it stays reviewable and trimmable before Save —
   * an endpoint states the levels its request schema accepts, which can be
   * more than the model behind it treats differently.
   *
   * An answer is discarded when the entry has since been removed or given
   * another endpoint or key, since it describes a server the entry no longer
   * names.
   *
   * Returns false when the endpoint had nothing to say, so the caller can fall
   * back.
   */
  const detectEffort = useCallback(
    async (key: string): Promise<boolean> => {
      const currentRequest = () => {
        const service = draft.current.entries.find(
          (entry) => entry.key === key,
        )?.service;
        return (
          service && {
            service,
            url: normalizeGatewayServiceUrl(service.url) ?? service.url,
            apiKey: sendableApiKey(service),
          }
        );
      };
      const asked = currentRequest();
      if (!asked) return true;
      const requestId = ++detectionRequestSeq.current;
      detectionRequestIds.current.set(key, requestId);
      const isCurrentRequest = () =>
        detectionRequestIds.current.get(key) === requestId;
      const asking: EffortDetection = { state: "asking" };
      setDetections((current) => ({ ...current, [key]: asking }));
      // A later question about the same entry owns the message by then.
      const settle = (detection: EffortDetection | undefined) =>
        setDetections((current) =>
          current[key] === asking && isCurrentRequest()
            ? { ...current, [key]: detection }
            : current,
        );
      let answer: Awaited<ReturnType<typeof api.detectGatewayServiceEffort>>;
      try {
        answer = await api.detectGatewayServiceEffort(
          asked.service.url,
          asked.apiKey,
        );
      } catch {
        answer = { detected: false, reason: "unreachable" };
      }
      if (!isCurrentRequest()) return true;
      const now = currentRequest();
      if (!now || now.url !== asked.url || now.apiKey !== asked.apiKey) {
        settle(undefined);
        return true;
      }
      if (!answer.detected) {
        settle({ state: "silent", reason: answer.reason });
        return false;
      }
      settle({
        state: "answered",
        levels: answer.levels,
        modelId: answer.modelId,
      });
      const stated = now.service.defaultEffortLevel;
      updateService(
        key,
        {
          effortLevels: answer.levels.length ? answer.levels : undefined,
          // The endpoint's own default is worth keeping when it named one, but
          // never over a default the user already stated and the answer still
          // lists.
          defaultEffortLevel:
            stated !== undefined && answer.levels.includes(stated)
              ? stated
              : answer.defaultLevel,
        },
        { save: true },
      );
      return answer.levels.length > 0;
    },
    [sendableApiKey, updateService],
  );

  /**
   * Let the endpoint decide this service's levels.
   *
   * Stating no levels *is* how a service defers to what YA can find out, so
   * the mode is the stored list being empty rather than a separate field. The
   * global switch is turned on with it: leaving it off would make this choice
   * mean "use the built-in families only", which is not what it says.
   */
  const chooseAskedEffort = useCallback(
    async (key: string) => {
      detectionRequestIds.current.delete(key);
      setDetections((current) =>
        current[key] ? { ...current, [key]: undefined } : current,
      );
      updateService(
        key,
        { effortLevels: undefined, defaultEffortLevel: undefined },
        { save: true },
      );
      if (!effortDetectionEnabled) {
        await updateSetting("gatewayServiceEffortDetection", true);
      }
    },
    [effortDetectionEnabled, updateService, updateSetting],
  );

  /**
   * Switch this service to a stated list, seeded with something real.
   *
   * The endpoint is asked first so the ticks start from what it actually
   * accepts and the user trims rather than guesses. An endpoint that says
   * nothing leaves every level YA names ticked, which is a starting point to
   * cut down — and it keeps the mode honest, since an empty list would snap
   * the radio straight back to asking.
   */
  const chooseStatedEffort = useCallback(
    async (key: string) => {
      if (await detectEffort(key)) return;
      updateService(
        key,
        {
          effortLevels: [...EFFORT_LEVEL_ORDER],
          defaultEffortLevel: undefined,
        },
        { save: true },
      );
    },
    [detectEffort, updateService],
  );

  const { entries, defaultKey } = currentDraft;

  return (
    <div id="provider-gateway-services" className={rowsStyles.subsection}>
      <h3>{t("providersGatewayServicesTitle")}</h3>
      <p className={rowsStyles.hint}>
        {t("providersGatewayServicesDescription")}{" "}
        <SettingsDocLink doc="topics/gateway-services.md" />
      </p>
      {/* What allowing a service means, and what CodexOSS falls back to when
          none is allowed: both are facts about the list rather than about any
          one entry, so they are stated once here instead of being repeated
          under every card's CodexOSS checkbox. */}
      <p className={rowsStyles.hint}>
        {t("providersGatewayServicesCodexHint")}
      </p>
      {entries.length > 1 && (
        <p className={rowsStyles.hint}>
          {t("providersGatewayServiceOrderHint")}
        </p>
      )}
      <div className={styles.setting}>
        <Switch
          label={<strong>{t("providersGatewayServiceExportTitle")}</strong>}
          aria-describedby={exportHintId}
          checked={exportEnabled}
          onCheckedChange={(checked) =>
            void updateSetting("gatewayServiceExportEnabled", checked)
          }
        />
        <p id={exportHintId} className={styles.hint}>
          {t("providersGatewayServiceExportDescription")}
        </p>
      </div>
      <div className={styles.setting}>
        <Switch
          label={
            <strong>{t("providersGatewayServiceEffortDetectionTitle")}</strong>
          }
          aria-describedby={effortDetectionHintId}
          checked={effortDetectionEnabled}
          onCheckedChange={(checked) =>
            void updateSetting("gatewayServiceEffortDetection", checked)
          }
        />
        <p id={effortDetectionHintId} className={styles.hint}>
          {t("providersGatewayServiceEffortDetectionDescription")}
        </p>
      </div>
      <form
        className={styles.form}
        onSubmit={(event) => {
          // Nothing here needs submitting — every field saves itself on blur —
          // but Enter in a text field would otherwise reload the page.
          event.preventDefault();
          void save();
        }}
      >
        {entries.map(({ key, service }, index) => {
          const loopback = isLoopbackGatewayUrl(service.url);
          const unsaved = unsavedAdditions.current.has(service);
          const detection = detections[key];
          // A stated list is exactly what makes this service's own levels
          // authoritative, so the radio reads off the list rather than out of
          // a separate stored mode that could disagree with it.
          const statesEffortLevels = !!service.effortLevels?.length;
          const invocations =
            exportEnabled && exportPaths && service.enabled && !unsaved
              ? gatewayServiceCliInvocations(service, exportPaths)
              : undefined;
          return (
            <fieldset className={styles.card} key={key}>
              <legend className={styles.legend}>
                <TextInput
                  size="small"
                  className={styles.id}
                  value={service.id}
                  maxLength={MAX_SERVICE_ID_LENGTH}
                  onChange={(event) => changeServiceId(key, event.target)}
                  onBlur={() => void save()}
                  aria-label={t("providersGatewayServiceIdAria")}
                />
                <span className={styles.reorder}>
                  <IconButton
                    size="small"
                    disabled={index === 0}
                    label={t("providersGatewayServiceMoveUp")}
                    onClick={() => moveService(index, -1)}
                  >
                    ↑
                  </IconButton>
                  <IconButton
                    size="small"
                    disabled={index === entries.length - 1}
                    label={t("providersGatewayServiceMoveDown")}
                    onClick={() => moveService(index, 1)}
                  >
                    ↓
                  </IconButton>
                </span>
              </legend>

              {/* The endpoint keeps its own row — a URL is the one long value
                  here — and the short fields after it pair off. Each hint sits
                  under its own field rather than as a full-width band between
                  rows, which is what made two services fill a phone screen. */}
              <Field
                label={t("providersGatewayServiceUrlLabel")}
                className={styles.span2}
              >
                <TextInput
                  type="url"
                  value={service.url}
                  placeholder={EXAMPLE_URL}
                  onChange={(event) =>
                    updateService(key, { url: event.target.value })
                  }
                  onBlur={() => leaveEndpointField(key)}
                />
              </Field>

              <Field
                label={t("providersGatewayServiceShortNameLabel")}
                hint={t("providersGatewayServiceShortNameHint")}
              >
                <TextInput
                  value={service.shortName}
                  maxLength={MAX_GATEWAY_SERVICE_SHORT_NAME_LENGTH}
                  placeholder={service.id}
                  onChange={(event) =>
                    updateService(key, {
                      shortName: event.target.value.trim(),
                    })
                  }
                  onBlur={() => void save()}
                />
              </Field>

              {/* Not a full-width band: three short checkboxes wrap to about
                  the height of the short-name hint beside them, so they fill
                  the cell that hint would otherwise leave empty. */}
              <div className={styles.row}>
                <Radio
                  name="gateway-default-service"
                  label={t("providersGatewayServiceDefault")}
                  // Only a saved entry can be the default; a save naming an
                  // unsaved one falls back to the first saved entry.
                  disabled={unsaved}
                  checked={defaultKey === key}
                  onCheckedChange={() => chooseDefault(key)}
                />
                <Checkbox
                  label={t("providersGatewayServiceEnabled")}
                  checked={service.enabled}
                  onCheckedChange={(enabled) =>
                    updateService(key, { enabled }, { save: true })
                  }
                />
                <Checkbox
                  label={t("providersGatewayServiceCodex")}
                  checked={service.codexEnabled}
                  onCheckedChange={(codexEnabled) =>
                    updateService(key, { codexEnabled }, { save: true })
                  }
                />
              </div>

              <Field label={t("providersGatewayServiceContextLabel")}>
                <TextInput
                  type="number"
                  min={1}
                  value={numberFieldValue(service.contextWindowTokens)}
                  onChange={(event) =>
                    updateService(key, {
                      contextWindowTokens: parseNumberField(event.target.value),
                    })
                  }
                  onBlur={() => void save()}
                />
              </Field>
              <Field
                label={t("providersGatewayServiceOutputLabel")}
                hint={t("providersGatewayServiceOutputHint")}
              >
                <TextInput
                  type="number"
                  min={1}
                  value={numberFieldValue(service.maxOutputTokens)}
                  onChange={(event) =>
                    updateService(key, {
                      maxOutputTokens: parseNumberField(event.target.value),
                    })
                  }
                  onBlur={() => void save()}
                />
              </Field>
              {supportsVisionChoice && (
                <Field
                  label={t("providersGatewayServiceVisionLabel")}
                  hint={t("providersGatewayServiceVisionHint")}
                >
                  <Select
                    value={overrideValue(service.supportsVision)}
                    onChange={(event) =>
                      updateService(
                        key,
                        {
                          supportsVision:
                            event.target.value === "inherit"
                              ? undefined
                              : event.target.value === "on",
                        },
                        { save: true },
                      )
                    }
                  >
                    <option value="inherit">
                      {t("providersGatewayServiceVisionCatalog")}
                    </option>
                    <option value="on">
                      {t("providersGatewayServiceVisionOn")}
                    </option>
                    <option value="off">
                      {t("providersGatewayServiceVisionOff")}
                    </option>
                  </Select>
                </Field>
              )}
              <p className={`${styles.hint} ${styles.wide}`}>
                {t("providersGatewayServiceSizesHint")}
              </p>

              {invocations && (
                <div className={`${styles.commands} ${styles.wide}`}>
                  <span>{t("providersGatewayServiceCliLabel")}</span>
                  <code>{invocations.claude}</code>
                  {invocations.codex && <code>{invocations.codex}</code>}
                  <code>{invocations.pi}</code>
                </div>
              )}

              <details className={`${styles.advanced} ${styles.wide}`}>
                <summary>{t("providersGatewayServiceAdvanced")}</summary>
                <div className={styles.advancedBody}>
                  <Field label={t("providersGatewayServiceLabelLabel")}>
                    <TextInput
                      value={service.label}
                      maxLength={MAX_GATEWAY_SERVICE_LABEL_LENGTH}
                      onChange={(event) =>
                        updateService(key, {
                          label: event.target.value.trim(),
                        })
                      }
                      onBlur={() => void save()}
                    />
                  </Field>

                  {supportsApiKey && (
                    <Field
                      label={t("providersGatewayServiceApiKeyLabel")}
                      hint={t("providersGatewayServiceApiKeyHint")}
                    >
                      <TextInput
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={service.apiKey ?? ""}
                        maxLength={MAX_GATEWAY_SERVICE_API_KEY_LENGTH}
                        onChange={(event) =>
                          updateService(key, {
                            apiKey: event.target.value || undefined,
                          })
                        }
                        onBlur={() => {
                          // Only a key typed here can need trimming; writing
                          // one merely tabbed past would claim it for this URL.
                          const apiKey = service.apiKey?.trim() || undefined;
                          if (apiKey !== service.apiKey)
                            updateService(key, { apiKey });
                          void save();
                        }}
                      />
                    </Field>
                  )}

                  <Field
                    label={t("providersGatewayServiceCommandLabel")}
                    hint={
                      loopback
                        ? t("providersGatewayServiceCommandHint")
                        : t("providersGatewayServiceCommandRemoteHint")
                    }
                    className={styles.span2}
                  >
                    <TextInput
                      value={service.serviceCommand ?? ""}
                      maxLength={MAX_GATEWAY_SERVICE_COMMAND_LENGTH}
                      disabled={!loopback}
                      placeholder={t(
                        "providersGatewayServiceCommandPlaceholder",
                      )}
                      onChange={(event) =>
                        updateService(key, {
                          serviceCommand:
                            event.target.value.trim() || undefined,
                        })
                      }
                      onBlur={() => void save()}
                    />
                  </Field>

                  <Checkbox
                    className={styles.wide}
                    label={t("providersGatewayServiceAutoStop")}
                    description={t("providersGatewayServiceAutoStopHint")}
                    checked={service.autoStop}
                    disabled={!loopback || !service.serviceCommand}
                    onCheckedChange={(autoStop) =>
                      updateService(key, { autoStop }, { save: true })
                    }
                  />
                  <Field label={t("providersGatewayServiceAutoStopAfter")}>
                    <TextInput
                      type="number"
                      min={0}
                      className={styles.delay}
                      value={service.autoStopAfterSeconds}
                      disabled={!service.autoStop}
                      onChange={(event) =>
                        updateService(key, {
                          autoStopAfterSeconds:
                            parseNumberField(event.target.value) ?? 0,
                        })
                      }
                      onBlur={() => void save()}
                    />
                  </Field>

                  <Field label={t("providersGatewayServiceMaxModelsLabel")}>
                    <TextInput
                      type="number"
                      min={1}
                      value={numberFieldValue(service.maxModels)}
                      onChange={(event) =>
                        updateService(key, {
                          maxModels: parseNumberField(event.target.value),
                        })
                      }
                      onBlur={() => void save()}
                    />
                  </Field>

                  <Field label={t("providersGatewayServiceWireApiLabel")}>
                    <Select
                      value={service.codexWireApi}
                      onChange={(event) =>
                        updateService(
                          key,
                          {
                            codexWireApi:
                              event.target.value === "responses"
                                ? "responses"
                                : "chat",
                          },
                          { save: true },
                        )
                      }
                    >
                      <option value="chat">chat/completions</option>
                      <option value="responses">responses</option>
                    </Select>
                  </Field>

                  <div className={`${styles.field} ${styles.wide}`}>
                    <span>{t("providersGatewayServiceEffortLabel")}</span>
                    <SegmentedControl
                      size="small"
                      activation="manual"
                      aria-label={t("providersGatewayServiceEffortLabel")}
                      value={statesEffortLevels ? "stated" : "ask"}
                      onChange={(mode) =>
                        void (mode === "ask"
                          ? chooseAskedEffort(key)
                          : chooseStatedEffort(key))
                      }
                      options={[
                        {
                          value: "ask",
                          label: t("providersGatewayServiceEffortModeAsk"),
                        },
                        {
                          value: "stated",
                          label: t("providersGatewayServiceEffortModeStated"),
                        },
                      ]}
                    />
                    <div className={styles.row}>
                      {EFFORT_LEVEL_ORDER.map((level) => (
                        <Checkbox
                          key={level}
                          label={level}
                          // Greyed out under "ask": the ticks are what "stated"
                          // means, so an editable tick there would be a second
                          // way to say the opposite of the chosen mode.
                          disabled={!statesEffortLevels}
                          checked={
                            service.effortLevels?.includes(level) ?? false
                          }
                          onCheckedChange={(checked) =>
                            updateService(
                              key,
                              toggledEffortLevel(service, level, { checked }),
                              { save: true },
                            )
                          }
                        />
                      ))}
                    </div>
                  </div>
                  <Field label={t("providersGatewayServiceEffortDefaultLabel")}>
                    <Select
                      value={service.defaultEffortLevel ?? ""}
                      disabled={!service.effortLevels?.length}
                      onChange={(event) =>
                        updateService(
                          key,
                          {
                            defaultEffortLevel: isEffortLevel(
                              event.target.value,
                            )
                              ? event.target.value
                              : undefined,
                          },
                          { save: true },
                        )
                      }
                    >
                      <option value="">
                        {t("providersGatewayServiceEffortDefaultUnknown")}
                      </option>
                      {(service.effortLevels ?? []).map((level) => (
                        <option value={level} key={level}>
                          {level}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  {detection && (
                    <p className={`${styles.hint} ${styles.wide}`}>
                      {detection.state === "asking"
                        ? t("providersGatewayServiceEffortDetecting")
                        : detection.state === "answered"
                          ? t("providersGatewayServiceEffortDetected", {
                              model: detection.modelId,
                              levels: detection.levels.join(", "),
                            })
                          : t(
                              EFFORT_DETECTION_FAILURE_MESSAGES[
                                detection.reason
                              ],
                            )}
                    </p>
                  )}
                  <p className={`${styles.hint} ${styles.wide}`}>
                    {t("providersGatewayServiceEffortHint")}
                  </p>

                  <Field label={t("providersGatewayServiceDisableAgentLabel")}>
                    <Select
                      value={overrideValue(service.disableAgent)}
                      onChange={(event) =>
                        updateService(
                          key,
                          {
                            disableAgent:
                              event.target.value === "inherit"
                                ? undefined
                                : event.target.value === "on",
                          },
                          { save: true },
                        )
                      }
                    >
                      <option value="inherit">
                        {t("providersGatewayServiceOverrideInherit")}
                      </option>
                      <option value="on">
                        {t("providersGatewayServiceOverrideOn")}
                      </option>
                      <option value="off">
                        {t("providersGatewayServiceOverrideOff")}
                      </option>
                    </Select>
                  </Field>

                  <Field
                    label={t("providersGatewayServiceDisablePlanModeLabel")}
                  >
                    <Select
                      value={overrideValue(service.disablePlanMode)}
                      onChange={(event) =>
                        updateService(
                          key,
                          {
                            disablePlanMode:
                              event.target.value === "inherit"
                                ? undefined
                                : event.target.value === "on",
                          },
                          { save: true },
                        )
                      }
                    >
                      <option value="inherit">
                        {t("providersGatewayServiceOverrideInherit")}
                      </option>
                      <option value="on">
                        {t("providersGatewayServiceOverrideOn")}
                      </option>
                      <option value="off">
                        {t("providersGatewayServiceOverrideOff")}
                      </option>
                    </Select>
                  </Field>

                  <Button
                    variant="danger-outline"
                    onClick={() =>
                      replaceEntries(
                        draft.current.entries.filter(
                          (entry) => entry.key !== key,
                        ),
                      )
                    }
                  >
                    {t("providersGatewayServiceRemove")}
                  </Button>
                </div>
              </details>
            </fieldset>
          );
        })}

        <div className={styles.actions}>
          <Button
            disabled={entries.length >= MAX_GATEWAY_SERVICES}
            onClick={() => {
              const added = newService(
                new Set(draftServices(draft.current).map(({ id }) => id)),
              );
              unsavedAdditions.current.set(added, true);
              replaceEntries([
                ...draft.current.entries,
                createDraftEntry(added),
              ]);
            }}
          >
            {t("providersGatewayServiceAdd")}
          </Button>
          {/* Each field writes itself when it loses focus, so this reports
              rather than commands: a Save button at the foot of a list this
              tall is scrolled out of sight exactly when it matters. */}
          <span className={styles.status} aria-live="polite">
            {isSaving
              ? t("providersSaving")
              : hasChanges
                ? t("providersGatewayServicePendingBlur")
                : t("providersGatewayServiceAutoSaved")}
          </span>
        </div>
        <p className={styles.hint}>
          {t("providersClaudeGatewayIsolationHint")}
        </p>
      </form>
    </div>
  );
}
