import type { useI18n } from "../i18n";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

export interface ToolbarPendingApprovalControl {
  type: "tool-approval" | "user-question";
  onExpand: () => void;
}

export function ToolbarPendingApproval({
  t,
  pendingApproval,
}: {
  t: ToolbarTranslate;
  pendingApproval: ToolbarPendingApprovalControl;
}) {
  return (
    <button
      type="button"
      className={`${toolbarModuleStyles.pendingApprovalIndicator} ${pendingApproval.type}`}
      onClick={pendingApproval.onExpand}
      title={
        pendingApproval.type === "tool-approval"
          ? t("toolbarPendingApprovalExpand")
          : t("toolbarPendingQuestionExpand")
      }
    >
      <span className={toolbarModuleStyles.pendingApprovalDot} />
      <span className={toolbarModuleStyles.pendingApprovalText}>
        {pendingApproval.type === "tool-approval"
          ? t("toolbarApproval")
          : t("toolbarQuestion")}
      </span>
    </button>
  );
}
