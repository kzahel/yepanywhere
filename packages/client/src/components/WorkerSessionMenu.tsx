import {
  SESSION_LABELS_CAPABILITY,
  serverHasCapability,
  type SessionMetadataResponse,
} from "@yep-anywhere/shared";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { api } from "../api/client";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { useGeneratedTitleLength } from "../hooks/useGeneratedTitleLength";
import { useProviders } from "../hooks/useProviders";
import { writeCurrentSourceMetadata } from "../hooks/useSessionRowActions";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { writeClipboardText } from "../lib/clipboard";
import type { SessionSubagent } from "../lib/sessionSubagentGroups";
import { ProjectBossMenuItems } from "./ProjectBossMenuItems";
import { SessionLabelsDialog } from "./SessionLabelsDialog";
import { SessionMenu } from "./SessionMenu";
import { SessionRenameEditor } from "./SessionRenameEditor";

type Worker = Extract<SessionSubagent, { kind: "created_session" }>;
type Edit = { id: string } & (
  | { kind: "title"; title: string }
  | { kind: "labels"; session: SessionMetadataResponse["session"] }
);

function useWorkerMenus() {
  const [editing, edit] = useState<Edit>();
  const { providers } = useProviders();
  const { version } = useVersion();
  const { generatedTitleLength } = useGeneratedTitleLength();
  return {
    editing,
    edit,
    providers,
    generatedTitleLength,
    labels: serverHasCapability(version, SESSION_LABELS_CAPABILITY),
  };
}

const WorkerMenus = createContext<ReturnType<typeof useWorkerMenus> | null>(
  null,
);

/** Keep a single editor alive across worker reordering and lifecycle changes. */
export function WorkerSessionMenus({ children }: { children: ReactNode }) {
  const menus = useWorkerMenus();
  const { editing, edit } = menus;
  const close = () => edit(undefined);
  return (
    <WorkerMenus.Provider value={menus}>
      {children}
      {editing?.kind === "title" && (
        <SessionRenameEditor
          initialTitle={editing.title}
          presentation="dialog"
          onCancel={close}
          onSave={async (title) => {
            try {
              await writeCurrentSourceMetadata(editing.id, {
                title: title.trim(),
              });
              close();
              return true;
            } catch {
              return false;
            }
          }}
        />
      )}
      {editing?.kind === "labels" && (
        <SessionLabelsDialog
          labels={editing.session.labels}
          inboxVisibility={editing.session.inboxVisibility}
          onSave={(updates) => writeCurrentSourceMetadata(editing.id, updates)}
          onClose={close}
        />
      )}
    </WorkerMenus.Provider>
  );
}

export function WorkerSessionMenu({
  row,
  href,
}: {
  row: Worker;
  href: string;
}) {
  const { id, projectId } = row;
  const { t } = useI18n();
  const toast = useOptionalToastContext()?.showToast;
  const menus = useContext(WorkerMenus);
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<SessionMetadataResponse>();
  // Workers can be outside the loaded sidebar. Read metadata only for the
  // open menu, so expanding a large roster makes no per-worker requests.
  useEffect(() => {
    if (!open) return;
    let current = true;
    void api.getSessionMetadata(projectId, id).then(
      (result) => {
        if (current) setDetail(result);
      },
      () => {
        if (current) toast?.(t("workerMenuLoadFailed"), "error");
      },
    );
    return () => {
      current = false;
    };
  }, [open, id, projectId, toast, t]);
  if (!menus) return null;
  const session = detail?.session;
  const processId =
    detail?.ownership.owner === "self" ? detail.ownership.processId : undefined;
  const title = session?.customTitle ?? row.title ?? session?.title ?? "";
  const prompt = session?.initialPrompt;
  const generate =
    session &&
    !session.routerBinding &&
    menus.providers.some(
      (provider) =>
        provider.name === session.provider && provider.supportsForkSession,
    );
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      toast?.(error instanceof Error ? error.message : String(error), "error");
    }
  };
  return (
    <SessionMenu
      useEllipsisIcon
      sessionId={id}
      projectId={projectId}
      nativeSessionId={session?.nativeSessionId}
      nativeSessionFamily={session?.nativeSessionFamily}
      isStarred={!!session?.isStarred}
      isArchived={!!session?.isArchived}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDetail(undefined);
      }}
      onToggleStar={
        session &&
        (() =>
          run(() =>
            writeCurrentSourceMetadata(id, { starred: !session.isStarred }),
          ))
      }
      onToggleArchive={
        session &&
        (() =>
          run(() =>
            writeCurrentSourceMetadata(id, { archived: !session.isArchived }),
          ))
      }
      onRename={() => menus.edit({ kind: "title", id, title })}
      onGenerateTitle={
        generate
          ? () =>
              run(async () => {
                toast?.(t("sessionRetitleGenerating"), "info");
                const proposal = await api.proposeSessionRetitle(
                  projectId,
                  id,
                  {
                    currentTitle: title,
                    lengthTarget: menus.generatedTitleLength,
                  },
                );
                await writeCurrentSourceMetadata(id, {
                  title: proposal.title.trim(),
                });
                toast?.(t("sessionRenamed"), "success");
              })
          : undefined
      }
      onEditLabels={
        session && menus.labels
          ? () => menus.edit({ kind: "labels", id, session })
          : undefined
      }
      onCopyPrompt={
        prompt
          ? async () => {
              if (!(await writeClipboardText(prompt)))
                toast?.(t("sessionMenuCopySessionIdFailed"), "error");
            }
          : undefined
      }
      processId={processId}
      onTerminate={
        processId
          ? () =>
              run(async () => {
                await api.abortProcess(processId, { blockResume: true });
                toast?.(t("sessionTerminated"), "success");
              })
          : undefined
      }
      onOpenNewTab={() => {
        window.open(href, "_blank", "noopener,noreferrer");
      }}
      additionalItems={() => (
        <ProjectBossMenuItems sessionId={id} projectId={projectId} />
      )}
    />
  );
}
