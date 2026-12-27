import { z } from "zod";
import { launchProvider, usageWindowFields } from "./selection-contracts.js";

export const usageQueryFields = z
  .object({
    provider: launchProvider
      .optional()
      .describe(
        "Configured provider. Omit for every configured provider that can report subscription limits.",
      ),
  })
  .strict();

export const providerUsageSchema = z.object({
  items: z.array(
    z.object({
      provider: launchProvider,
      status: z
        .enum(["observed", "not-observed", "unavailable", "unsupported"])
        .describe(
          "observed: windows are present. not-observed: YA has no reading yet and this request does not start one. unavailable: the direct login has no subscription limits or could not be read. unsupported: this provider cannot report limits. Only observed says anything about capacity.",
        ),
      source: z
        .enum(["live", "last-observed"])
        .optional()
        .describe(
          "live: read for this request or within the last minute. last-observed: the latest reading YA made for its own UI, of any age; windows marked estimated are brought up to now.",
        ),
      observedAt: z.string().optional(),
      windows: z
        .array(
          z.object({
            id: z.string(),
            ...usageWindowFields,
            estimated: z
              .literal(true)
              .optional()
              .describe(
                "Projected from local token counts since observedAt, not reported by the provider.",
              ),
            label: z.string().optional(),
            models: z
              .array(z.string())
              .optional()
              .describe(
                "Model ids this limit applies to. Absent: the whole account, or the category when present.",
              ),
            category: z.literal("oauthApps").optional(),
          }),
        )
        .optional(),
    }),
  ),
});
export type ApiProviderUsage = z.infer<typeof providerUsageSchema>;
