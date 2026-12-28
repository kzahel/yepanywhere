/**
 * Symbol used to mark requests as pre-authenticated from trusted internal WS
 * sources (SRP tunnel or trusted local websocket policy).
 *
 * The auth middleware checks for this symbol and skips local password auth.
 * Using a Symbol ensures this cannot be forged by external HTTP clients.
 */
export const WS_INTERNAL_AUTHENTICATED = Symbol("ws-internal-authenticated");

/**
 * Context variable set on a WebSocket upgrade that carried no accepted login
 * and was admitted only so its socket can log in over SRP. That socket gets
 * no other trust, whatever its peer address or a later settings change.
 */
export const WS_REQUIRES_SRP_VARIABLE = "wsRequiresSrp";
