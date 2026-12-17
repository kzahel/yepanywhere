import { z } from "zod";
import {
  ROUTER_SWITCH_ACCOUNT_PATTERN,
  ROUTER_SWITCH_POOL_PATTERN,
} from "../services/session-router-account-target.js";
import { requestIdSchema } from "./command-contracts.js";
import { routerIdSchema, routingSchema } from "./selection-contracts.js";

const poolAccount = z.strictObject({
  routerId: routerIdSchema
    .optional()
    .describe(
      "Router for the pool and account; the switch uses exactly this router. Omit it to use the one connected router that offers routerPoolId. Several matches fail with router_ambiguous asking for routerId.",
    ),
  routerPoolId: z.guid().regex(ROUTER_SWITCH_POOL_PATTERN),
  routerAccountId: z.string().regex(ROUTER_SWITCH_ACCOUNT_PATTERN),
});
const direct = z.strictObject({ direct: z.literal(true) });

export const switchRouterAccountBody = z.union([poolAccount, direct]);
export const switchRouterAccountRequest = z.union([
  poolAccount.extend({ requestId: requestIdSchema }),
  direct.extend({ requestId: requestIdSchema }),
]);
export type SwitchRouterAccountRequest = z.infer<
  typeof switchRouterAccountRequest
>;

export const routerAccountSwitchResult = z.object({
  routerBinding: routingSchema
    .omit({ mode: true })
    .required({ routerId: true, accountId: true })
    .extend({
      id: z.string(),
      provider: z.enum(["claude", "codex", "antigravity"]),
    })
    .nullable(),
});
