/** How a wait's external work can be checked for life. Only `pid` is probed. */
export interface SessionWaitLiveness {
  kind: "pid" | "systemd-user-service" | "custom";
  pid?: number;
  unit?: string;
  host?: string;
}

/** Something a user may open to look at the external work. */
interface SessionWaitInspect {
  label: string;
  kind: "log" | "json" | "file" | "url";
  path: string;
}

export type SessionWaitStatus =
  | "pending"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired"
  | "orphaned";

/** An outcome a caller may report; expiry and orphaning are the server's. */
export type SessionWaitResolution = "completed" | "failed" | "cancelled";

/** External work a session awaits, independent of its provider process. */
export interface SessionWait {
  waitId: string;
  source: string;
  label: string;
  summary?: string;
  status: SessionWaitStatus;
  outcome?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  expectedAt?: string;
  expiresAt: string;
  /** Pending past its expected time. Computed on read. */
  overdue: boolean;
  resolvedByInputId?: string;
  /** While pending, the session's idle provider process is not reaped. */
  keepAlive?: boolean;
  resources?: string[];
  liveness?: SessionWaitLiveness;
  inspect?: SessionWaitInspect[];
}
