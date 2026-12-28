import { useLocation } from "react-router-dom";
import { acknowledgeDeliveredTurn } from "../lib/deliveredTurnAcknowledgement";
import {
  useSessionMessageNavigation,
  type MessageNavigationOptions,
} from "./useSessionMessageNavigation";

type NavigationOptions = Omit<
  MessageNavigationOptions,
  "target" | "enabled" | "onResolved" | "onError"
> & {
  onError(kind: "unavailable" | "acknowledgement", dismiss?: () => void): void;
};

export function useNonHumanUserTurnNavigation(options: NavigationOptions) {
  const location = useLocation();
  const target = new URLSearchParams(location.search).get("nonHumanTurn");
  const acknowledge = (messageId: string) =>
    acknowledgeDeliveredTurn(options.sessionId!, messageId);
  useSessionMessageNavigation({
    ...options,
    target,
    enabled: true,
    onResolved: acknowledge,
    onError: (kind) => {
      if (kind === "unavailable" && target && options.sessionId) {
        options.onError("unavailable", () => {
          void acknowledge(target).catch(() => {
            options.onError("acknowledgement");
          });
        });
        return;
      }
      options.onError(kind === "completion" ? "acknowledgement" : kind);
    },
  });
}
