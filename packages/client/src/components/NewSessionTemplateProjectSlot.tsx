import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import type { ProjectTemplateChoice } from "../api/projectTemplatesClient";
import type {
  NewProjectPanel,
  NewProjectTarget,
} from "../hooks/useNewProjectPanel";
import { getShowThinkingSetting } from "../hooks/useModelSettings";
import type { useNewSessionOptions } from "../hooks/useNewSessionOptions";
import type { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { projectNameForEntry } from "../lib/newProjectPath";
import { templateStartDisabledReason } from "../lib/newSessionStartDecisions";
import {
  type ComposerAttachment,
  isComposerStagedAttachment,
  toPersistedStagedAttachmentRef,
} from "../lib/sessionComposerAttachments";
import { templateSessionSettings } from "../lib/templateSessionSettings";
import type { Project } from "../types";
import styles from "./NewSessionForm.module.css";
import { TemplateProjectForm } from "./TemplateProjectForm";

/**
 * Creating and preparing a project from the chosen template. It stays mounted
 * while hidden, so a creation restored after a reload can report itself.
 */
export function NewSessionTemplateProjectSlot({
  attachments,
  clientSummarySourceKey,
  message,
  onStarted,
  options: newSessionOptions,
  panel: {
    emptyMessageKey,
    handleTemplateBusyChange,
    handleTemplateRecovered,
    templateError,
    templateProjectBusy,
  },
  projects,
  target: {
    creatingTemplateProject,
    newProjectBase,
    newProjectTarget,
    newProjectTemplate,
  },
  templates,
  uploadsInFlight,
  versionInfo,
}: {
  attachments: ComposerAttachment[];
  clientSummarySourceKey: string;
  message: string;
  onStarted: (projectId: string, sessionId: string) => void;
  options: ReturnType<typeof useNewSessionOptions>;
  panel: NewProjectPanel;
  projects: Project[];
  target: NewProjectTarget;
  templates: ProjectTemplateChoice[];
  uploadsInFlight: number;
  versionInfo: ReturnType<typeof useVersion>["version"];
}) {
  const { t } = useI18n();
  const stagedPendingFileRefs = attachments
    .filter(isComposerStagedAttachment)
    .map(toPersistedStagedAttachmentRef);
  const disabledReason = templateStartDisabledReason({
    fileCount: attachments.length + uploadsInFlight,
    uploadsInFlight,
    templateAcceptsAttachments: serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.templatePreparationAttachments.name,
    ),
    hasSelectedProviderModel: newSessionOptions.hasSelectedProviderModel,
  });
  return (
    <div
      className={styles.templateProjectSlot}
      hidden={!creatingTemplateProject && !templateProjectBusy}
    >
      <TemplateProjectForm
        key={clientSummarySourceKey}
        templates={templates}
        emptyMessage={templateError ?? t(emptyMessageKey)}
        projects={projects}
        pathBase={newProjectBase}
        chosen={
          newProjectTemplate && {
            template: newProjectTemplate,
            name: newProjectTarget ? projectNameForEntry(newProjectTarget) : "",
            path: newProjectTarget?.path ?? "",
          }
        }
        onRecovered={handleTemplateRecovered}
        intent={message}
        onBusyChange={handleTemplateBusyChange}
        stagedAttachments={
          stagedPendingFileRefs[0]
            ? {
                batchId: stagedPendingFileRefs[0].batchId,
                refs: stagedPendingFileRefs,
              }
            : undefined
        }
        disabledReason={disabledReason ? t(disabledReason) : undefined}
        sessionSettings={templateSessionSettings(
          newSessionOptions,
          getShowThinkingSetting(),
        )}
        onStarted={onStarted}
      />
    </div>
  );
}
