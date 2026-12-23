/**
 * Set on a session-detail message whose hidden tool bodies or thinking text
 * were omitted from a Conversation View response. The complete message is
 * available from the session's message hydration route.
 */
export interface TrimmedBodyMarker {
  _bodyTrimmed?: true;
}

export function isBodyTrimmed(message: object): boolean {
  return (message as TrimmedBodyMarker)._bodyTrimmed === true;
}
