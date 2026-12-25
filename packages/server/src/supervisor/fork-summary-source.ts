import type { SessionCopyResult } from "./session-copy-types.js";

export function forkSummarySource(generator: SessionCopyResult) {
  const {
    sessionId: generatorSessionId,
    sessionSandbox,
    gatewayRoute,
  } = generator;
  return {
    generatorSessionId,
    sessionSandbox,
    ...(gatewayRoute === undefined ? {} : { gatewayRoute }),
  };
}
