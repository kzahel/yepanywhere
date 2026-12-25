import {
  fromUrlProjectId,
  PUBLIC_SHARE_MAX_WORKERS,
  type CreatePublicSessionShareRequest,
} from "@yep-anywhere/shared";
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useProjectName } from "../hooks/useProjectName";
import { useI18n } from "../i18n";
import styles from "./SessionShareModal.module.css";
import { Switch } from "./ui/Switch";

export type ShareSelection = Pick<
  CreatePublicSessionShareRequest,
  "includeSubagents" | "workerSessionIds"
>;

export function ShareDelegationOptions({
  sessionId,
  selection,
  onChange,
  disabled,
}: {
  sessionId: string;
  selection: ShareSelection;
  onChange: (selection: ShareSelection) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const roster = useProjectBosses();
  const projectName = useProjectName();
  const boss = roster.bosses.find((entry) => entry.sessionId === sessionId);
  const workers = roster.members.filter(
    (member) => member.projectId === boss?.projectId,
  );
  const selected = selection.workerSessionIds ?? [];
  const missing = selected.filter(
    (id) => !workers.some((worker) => worker.sessionId === id),
  );
  const toggleWorker = (id: string, checked: boolean) => {
    const ids = checked
      ? [...selected, id]
      : selected.filter((item) => item !== id);
    onChange({ ...selection, workerSessionIds: ids.length ? ids : undefined });
  };
  return (
    <div className={styles.delegation}>
      <strong>{t("sessionShareNewLinks")}</strong>
      <Switch
        label={t("sessionShareSubagents")}
        disabled={disabled}
        checked={selection.includeSubagents ?? false}
        onCheckedChange={(checked) =>
          onChange({ ...selection, includeSubagents: checked || undefined })
        }
      />
      {(workers.length > 0 || missing.length > 0) && (
        <details>
          <summary>
            {t("sessionShareWorkers", { count: selected.length })}
          </summary>
          <div className={styles.workerList}>
            {workers.map((worker) => (
              <Switch
                key={worker.sessionId}
                disabled={
                  disabled ||
                  (selected.length >= PUBLIC_SHARE_MAX_WORKERS &&
                    !selected.includes(worker.sessionId))
                }
                label={
                  <>
                    {worker.title || worker.sessionId}
                    <br />
                    <span className={styles.sessionShareReadonlyNote}>
                      {projectName(
                        worker.sessionProjectId ?? worker.projectId,
                      ) ||
                        fromUrlProjectId(
                          worker.sessionProjectId ?? worker.projectId,
                        )}
                    </span>
                  </>
                }
                checked={selected.includes(worker.sessionId)}
                onCheckedChange={(checked) =>
                  toggleWorker(worker.sessionId, checked)
                }
              />
            ))}
            {missing.map((id) => (
              <Switch
                key={id}
                checked
                disabled={disabled}
                label={t("sessionShareMissingWorker", { id })}
                onCheckedChange={() => toggleWorker(id, false)}
              />
            ))}
          </div>
        </details>
      )}
      <p className={styles.sessionShareReadonlyNote}>
        {t("sessionShareQuotes")}
      </p>
      {(selected.length > 0 || selection.includeSubagents) && (
        <p className={styles.sessionShareReadonlyNote}>
          {t("sessionShareWorkerScope")}
        </p>
      )}
      {selection.includeSubagents && (
        <p className={styles.sessionShareReadonlyNote}>
          {t("sessionShareFutureSubagents")}
        </p>
      )}
    </div>
  );
}
