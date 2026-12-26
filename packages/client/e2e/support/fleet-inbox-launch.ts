import { requestJson, resolveConnection } from "../../../../scripts/ya-v0.mjs";
import { createAgentApiLaunch } from "../../../server/src/agent-api/launch.js";
import type { StartSessionOptions } from "../../../server/src/sdk/providers/types.js";
import type { ApiServer } from "../../../server/src/core-api/contracts.js";
import type { ApiReceiptFollow } from "../../../server/src/core-api/receipt-follow.js";
import type { ApiReceipt } from "../../../server/src/core-api/command-contracts.js";

/** The mock provider has no native child to inherit the launch's private v0 endpoint. */
export async function launchFleetChildren(
  options: StartSessionOptions,
  sessionId: string,
) {
  if (!options.agentApi?.peerAccess || !options.onAgentApiRead)
    throw new Error("Missing Hub launch grant");
  const launch = await createAgentApiLaunch({
    ...options.agentApi,
    sessionId: () => sessionId,
    read: options.onAgentApiRead,
  });
  try {
    const connection = resolveConnection({}, launch.environment);
    async function api<T>(
      pathname: string,
      body?: object,
      after?: string,
    ): Promise<T> {
      const response = await requestJson(connection, {
        pathname,
        query: after ? { after } : undefined,
        body,
        ...(body && {
          method: "POST",
          headers: { "Idempotency-Key": "fleet-inbox-child" },
        }),
      });
      if (response.status >= 400)
        throw new Error(`${pathname}: ${response.raw}`);
      return response.data;
    }
    const { items } = await api<{ items: ApiServer[] }>("/v0/servers");
    for (const peer of items.filter((server) => !server.local)) {
      const base = `/v0/servers/${peer.id}`;
      const { icon } = await api<ApiServer>(base);
      const task =
        icon === "🍏" ? "Build the macOS app" : "Check the release build";
      let receipt = await api<ApiReceipt>(base + "/sessions", {
        projectId: Buffer.from(options.cwd).toString("base64url"),
        provider: "claude",
        prompt: task,
        title: task,
      });
      let cursor: string | undefined;
      while (receipt.state === "dispatching" || receipt.state === "queued") {
        const next = await api<ApiReceiptFollow>(
          base + "/receipts/" + receipt.id + "/follow",
          undefined,
          cursor,
        );
        cursor = next.cursor;
        if (next.receipt) receipt = next.receipt;
      }
      if (receipt.state !== "accepted")
        throw new Error(JSON.stringify(receipt.failure));
    }
  } catch (error) {
    console.error("Fleet launch failed", error);
    throw error;
  } finally {
    await launch.dispose();
  }
}
