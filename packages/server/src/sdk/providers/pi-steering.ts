import type { ProviderSteeringCapabilities } from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import type { UserMessage } from "../types.js";
import type { PiRpcClient } from "./pi-rpc-client.js";
import {
  namePiUserTurn,
  piNamesUserTurns,
  withdrawPiUserTurn,
} from "./pi-user-turns.js";

// Pi's one-at-a-time and all modes only change batching at the tool boundary.
export const piSteeringCapabilities = {
  selection: "per-message",
  modes: ["gentle"],
  defaultMode: "gentle",
} as const satisfies ProviderSteeringCapabilities;

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

function rawImageMimeType(data: string): string {
  const header = Buffer.from(data.slice(0, 16), "base64");
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  const signature = header.toString("latin1");
  if (signature.startsWith("GIF")) return "image/gif";
  if (signature.startsWith("RIFF") && signature.slice(8) === "WEBP") {
    return "image/webp";
  }
  if (signature.startsWith("BM")) return "image/bmp";
  return "image/png";
}

function inlineImage(image: string): PiImageContent {
  const prefix = /^data:([^;]+);base64,/.exec(image);
  return {
    type: "image",
    data: prefix ? image.slice(prefix[0].length) : image,
    mimeType: prefix?.[1] ?? rawImageMimeType(image),
  };
}

export interface PreservedPiSteer {
  uuid?: string;
  text: string;
  images: PiImageContent[];
}

export function createPiSteering(
  client: Pick<PiRpcClient, "request">,
  isTurnActive: () => boolean,
  acknowledge: (message: UserMessage) => void,
) {
  let interrupting: Promise<boolean> | undefined;
  /** Accepted steers, and whether Pi will report each one's delivery by ID. */
  let undelivered: { steer: PreservedPiSteer; named: boolean }[] = [];
  const preserved: PreservedPiSteer[] = [];
  // One at a time, so a name always reaches pi's hooks beside its own steer.
  let previousSteer: Promise<unknown> = Promise.resolve();
  /** The steer being sent, until Pi reports delivering it. */
  let undeliveredSend: string | undefined;

  async function sendSteer(message: UserMessage): Promise<boolean> {
    const unavailable = () => !isTurnActive() || interrupting !== undefined;
    // Process expands attachment references before it calls steer.
    if (unavailable() || message.attachments?.length) return false;
    const canName = await piNamesUserTurns(client);
    if (unavailable()) return false;
    const images = message.images?.filter(Boolean).map(inlineImage) ?? [];
    const text = message.documents?.length
      ? `${message.text}\n\nAttached documents: ${message.documents.join(", ")}`
      : message.text;
    const uuid = canName ? message.uuid : undefined;
    const naming = uuid && namePiUserTurn(client, [uuid], text, true);
    undeliveredSend = uuid;
    let named = false;
    let handled = false;
    try {
      const response = await client.request({
        type: "steer",
        message: text,
        ...(images.length > 0 ? { images } : {}),
      });
      handled =
        (response.data as { disposition?: unknown } | undefined)
          ?.disposition === "handled";
      if (response.success !== true || handled)
        withdrawPiUserTurn(client, uuid);
      if (response.success !== true) return false;
      named = (await naming) === true;
    } catch {
      // Pi may still take it, while YA sends the message again as a turn.
      withdrawPiUserTurn(client, uuid, true);
      return false;
    }

    // If Pi settled while the RPC was in flight, clear Pi's idle steering
    // queue and reject so Process queues the message as a normal turn.
    if (!isTurnActive()) {
      await client.request({ type: "clear_queue" }, 5000).catch(() => {});
      return false;
    }

    if (!handled && undeliveredSend === uuid)
      undelivered.push({ steer: { uuid: message.uuid, text, images }, named });
    // Both "queued" and "handled" transfer ownership to Pi. Older Pi
    // versions acknowledge with success alone.
    try {
      acknowledge(message);
    } catch (error) {
      getLogger().error({ err: error }, "Could not report accepted Pi steer");
    }
    return true;
  }

  return {
    steerConsumptionReported: true,
    markDelivered(
      source: "user_message" | "turn_complete" = "user_message",
      messageId?: string,
    ): void {
      // During an interrupt, agent_settled arrives before abort's response;
      // keep undelivered steers until interrupt() clears Pi's queue.
      if (source === "turn_complete" && interrupting !== undefined) return;
      if (messageId) {
        // Pi delivers steers one per tool boundary; the others still wait.
        if (undeliveredSend === messageId) undeliveredSend = "";
        undelivered = undelivered.filter(
          ({ steer }) => steer.uuid !== messageId,
        );
        return;
      }
      // A message without an ID can be another extension's, so it says nothing
      // about a steer Pi reports by ID. The end of the turn covers them all.
      undelivered =
        source === "turn_complete"
          ? []
          : undelivered.filter(({ named }) => named);
    },
    takePreserved(): PreservedPiSteer[] {
      return preserved.splice(0, preserved.length);
    },
    steer(message: UserMessage): Promise<boolean> {
      const sent = previousSteer.then(() => sendSteer(message));
      previousSteer = sent.catch(() => {});
      return sent;
    },
    interrupt(): Promise<boolean> {
      // After abort, Pi retains queued steers and would deliver them AFTER the
      // next user prompt, inverting chronology. Clear Pi's queue and preserve
      // undelivered steers to prepend to the next turn in chronological order.
      interrupting ??= client
        .request({ type: "abort" }, 5000)
        .then(
          async (response) => {
            if (!response.success) return false;
            if (undelivered.length > 0) {
              const cleared = await client
                .request({ type: "clear_queue" }, 5000)
                .catch(() => undefined);
              // Pi returns the steers it still held. It delivers YA's in order,
              // so any beyond that count were delivered without their ID.
              const held = (cleared?.data as { steering?: unknown } | undefined)
                ?.steering;
              const kept = Array.isArray(held)
                ? undelivered.slice(
                    Math.max(0, undelivered.length - held.length),
                  )
                : undelivered;
              preserved.push(...kept.map(({ steer }) => steer));
              undelivered = [];
            }
            return true;
          },
          () => false,
        )
        .finally(() => {
          interrupting = undefined;
        });
      return interrupting;
    },
  };
}
