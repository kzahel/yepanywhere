import type {
  AgentActivity,
  AppSessionSummary,
  PendingInputType,
  ProviderChildSessionSummary,
  ProviderName,
  SessionClearloopBadge,
  SessionCreationProvenance,
} from "@yep-anywhere/shared";
import type { SessionStatus } from "../types";

/** An item in the global sessions list. */
export interface GlobalSessionItem
  extends Pick<
    AppSessionSummary,
    | "nativeSessionId"
    | "nativeSessionFamily"
    | "labels"
    | "inboxVisibility"
    | "worktreePath"
  > {
  creationProvenance?: SessionCreationProvenance;
  nonHumanUserTurn?: AppSessionSummary["nonHumanUserTurn"];
  asyncQuestions?: AppSessionSummary["asyncQuestions"];
  id: string;
  title?: string | null;
  fullTitle?: string | null;
  createdAt?: string;
  updatedAt: string;
  messageCount?: number;
  provider: ProviderName;
  /** Last active model for this session (from JSONL), for list/badge display. */
  model?: string;
  projectId: string;
  projectName: string;
  ownership: SessionStatus;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  hasUnread?: boolean;
  customTitle?: string;
  isArchived?: boolean;
  isStarred?: boolean;
  /** User-named sidebar category; absent when the session has none. */
  sidebarCategory?: string;
  /** Its project's boss, or put under it (topics/project-boss.md). */
  projectBossRole?: "boss" | "member";
  /** Limited user who started the session; absent means the superuser. */
  createdByUser?: string;
  /** API program that created the session; it lists under its own section. */
  apiClient?: string;
  /** True when an explicit manual termination disabled resume. */
  autoResumeDisabled?: boolean;
  /** Interactive Mother session for a YA-owned `/btw` aside. */
  parentSessionId?: string;
  parentSessionKind?: "btw-aside";
  /** Source session whose provider transcript was cloned or forked. */
  forkedFromSessionId?: string;
  /**
   * Local session whose durable `created_session` relationship created this
   * one. Operator-only and absent on older servers; absence is not proof.
   */
  createdBySessionId?: AppSessionSummary["createdBySessionId"];
  /** Iterations a running `/clearloop` still has to do; absent when none runs. */
  clearloop?: SessionClearloopBadge;
  /** Initial prompt text accepted by YA for new-session recovery/copy. */
  initialPrompt?: string;
  /** SSH host alias for remote execution (undefined = local) */
  executor?: string;
  /** Capped excerpt of the most recent regular agent turn (hover card). */
  lastAgentText?: string;
  /**
   * When someone last wrote into this session. Sidebar chronology is stated in
   * the reader's own turns, and taking it from the server means a browser that
   * has never opened the session still places it where the others do.
   */
  lastHumanTurnAt?: string;
  /** Provider-launched child work nested under this parent. Absent on older servers. */
  providerChildren?: ProviderChildSessionSummary[];
  /** Client time its children were last read; never on the wire. */
  providerChildrenObservedAt?: number;
}
