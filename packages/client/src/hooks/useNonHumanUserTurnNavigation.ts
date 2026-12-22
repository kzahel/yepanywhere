import { useLocation } from "react-router-dom";
import { api } from "../api/client";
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
  const acknowledge = async (messageId: string) => {
    const seen = await api.markSessionSeen(
      options.sessionId!,
      undefined,
      messageId,
      messageId,
    );
    // The server keeps a receipt it could not match, so a false answer is
    // the acknowledgement failure this hook reports.
    if (seen.acknowledged === false) {
      throw new Error(`Delivered turn ${messageId} was not acknowledged`);
    }
  };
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
