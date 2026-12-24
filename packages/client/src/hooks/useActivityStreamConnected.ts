import { useSyncExternalStore } from "react";
import { activityBus } from "../lib/activityBus";

const subscribe = (listener: () => void) =>
  activityBus.subscribeConnected(listener);
const getConnected = () => activityBus.connected;

/** Whether any retained activity stream is open, updated as it changes. */
export function useActivityStreamConnected(): boolean {
  return useSyncExternalStore(subscribe, getConnected, getConnected);
}
