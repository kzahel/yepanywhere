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

export function createPiSteering(
  client: Pick<PiRpcClient, "request">,
  isTurnActive: () => boolean,
  acknowledge: (message: UserMessage) => void,
) {
  let interrupting: Promise<boolean> | undefined;
  return {
    steerConsumptionReported: true,
    async steer(message: UserMessage): Promise<boolean> {
      // Process expands attachment references before it calls steer.
      if (!isTurnActive() || interrupting || message.attachments?.length) {
        return false;
      }
      const images = message.images?.filter(Boolean).map(inlineImage);
      const text = message.documents?.length
        ? `${message.text}\n\nAttached documents: ${message.documents.join(", ")}`
        : message.text;
      try {
        const response = await client.request({
          type: "steer",
          message: text,
          ...(images?.length ? { images } : {}),
        });
        if (response.success !== true) return false;
      } catch {
        return false;
      }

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
      // Pi keeps accepted inputs on abort. clear_queue would drop them outside
      // the YA queue, which Process drains separately after interruption.
      interrupting ??= client
        .request({ type: "abort" }, 5000)
        .then(
          (response) => response.success,
          () => false,
        )
        .finally(() => {
          interrupting = undefined;
        });
      return interrupting;
    },
  };
}
