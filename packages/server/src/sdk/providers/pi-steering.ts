import type { ProviderSteeringCapabilities } from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import type { UserMessage } from "../types.js";
import type { PiRpcClient } from "./pi-rpc-client.js";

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
  text: string;
  images: PiImageContent[];
}

export function createPiSteering(
  client: Pick<PiRpcClient, "request">,
  isTurnActive: () => boolean,
  acknowledge: (message: UserMessage) => void,
) {
  let interrupting: Promise<boolean> | undefined;
  const undelivered: PreservedPiSteer[] = [];
  const preserved: PreservedPiSteer[] = [];

  return {
    steerConsumptionReported: true,
    markDelivered(
      source: "user_message" | "turn_complete" = "user_message",
    ): void {
      // During an interrupt, agent_settled arrives before abort's response;
      // keep undelivered steers until interrupt() clears Pi's queue.
      if (source === "turn_complete" && interrupting) return;
      undelivered.length = 0;
    },
    takePreserved(): PreservedPiSteer[] {
      return preserved.splice(0, preserved.length);
    },
    async steer(message: UserMessage): Promise<boolean> {
      // Process expands attachment references before it calls steer.
      if (!isTurnActive() || interrupting || message.attachments?.length) {
        return false;
      }
      const images = message.images?.filter(Boolean).map(inlineImage) ?? [];
      const text = message.documents?.length
        ? `${message.text}\n\nAttached documents: ${message.documents.join(", ")}`
        : message.text;
      try {
        const response = await client.request({
          type: "steer",
          message: text,
          ...(images.length > 0 ? { images } : {}),
        });
        if (response.success !== true) return false;
      } catch {
        return false;
      }

      // If Pi settled while the RPC was in flight, clear Pi's idle steering
      // queue and reject so Process queues the message as a normal turn.
      if (!isTurnActive()) {
        await client.request({ type: "clear_queue" }, 5000).catch(() => {});
        return false;
      }

      undelivered.push({ text, images });
      // Both "queued" and "handled" transfer ownership to Pi. Older Pi
      // versions acknowledge with success alone.
      try {
        acknowledge(message);
      } catch (error) {
        getLogger().error({ err: error }, "Could not report accepted Pi steer");
      }
      return true;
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
              await client
                .request({ type: "clear_queue" }, 5000)
                .catch(() => {});
              preserved.push(...undelivered.splice(0, undelivered.length));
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
