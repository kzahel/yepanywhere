/** Matches the server's `/api/auth/enable` and `/change-password` minimum. */
export const LOCAL_PASSWORD_MIN_LENGTH = 6;

export type PasswordFeedback =
  | { kind: "short"; length: number }
  | { kind: "mismatch" }
  | { kind: "match" }
  | null;

/** Live feedback while a new password and its confirmation are typed. */
export function passwordFeedback(
  password: string,
  confirm: string,
): PasswordFeedback {
  if (!password) return null;
  if (password.length < LOCAL_PASSWORD_MIN_LENGTH) {
    return { kind: "short", length: password.length };
  }
  if (!confirm) return null;
  if (confirm === password) return { kind: "match" };
  // A confirmation still being typed toward the password is not a mismatch yet.
  if (confirm.length < password.length && password.startsWith(confirm)) {
    return null;
  }
  return { kind: "mismatch" };
}
