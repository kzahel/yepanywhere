type SecurityClientServiceErrorCode =
  | "security_client_unknown"
  | "security_client_revoked"
  | "security_client_request_conflict"
  | "security_client_audit_capacity"
  | "security_client_proof_invalid"
  | "security_client_transport_required"
  | "security_client_connection_bound";

export class SecurityClientServiceError extends Error {
  constructor(
    readonly code: SecurityClientServiceErrorCode,
    readonly status: 400 | 404 | 409 | 410,
    message: string,
  ) {
    super(message);
    this.name = "SecurityClientServiceError";
  }
}
