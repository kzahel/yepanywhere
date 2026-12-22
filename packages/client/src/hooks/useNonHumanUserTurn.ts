import { useSessionNonHumanUserTurn } from "../lib/clientSummaryStore";

export function useNonHumanUserTurn(sessionId: string) {
  return useSessionNonHumanUserTurn(sessionId);
}
