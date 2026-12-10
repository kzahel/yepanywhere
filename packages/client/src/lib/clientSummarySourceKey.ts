import { createContext, useContext, useSyncExternalStore } from "react";

type StoreListener = () => void;

import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  type ClientSummarySourceKey,
} from "./clientSourceIdentity";
export {
  asClientSummarySourceKey,
  createClientSummaryHostSourceKey,
  createClientSummaryDirectSourceKey,
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY,
  type ClientSummarySourceKey,
} from "./clientSourceIdentity";

export const ClientSummarySourceKeyContext =
  createContext<ClientSummarySourceKey | null>(null);

const noopSubscribe = () => () => {};

const currentSourceKeyListeners = new Set<StoreListener>();
let currentClientSummarySourceKey = LOCAL_CLIENT_SUMMARY_SOURCE_KEY;

export function getCurrentClientSummarySourceKey(): ClientSummarySourceKey {
  return currentClientSummarySourceKey;
}

export function subscribeClientSummarySourceKey(
  listener: StoreListener,
): () => void {
  currentSourceKeyListeners.add(listener);
  return () => {
    currentSourceKeyListeners.delete(listener);
  };
}

export function useClientSummarySourceKey(): ClientSummarySourceKey {
  const contextSourceKey = useContext(ClientSummarySourceKeyContext);
  return useSyncExternalStore(
    contextSourceKey === null ? subscribeClientSummarySourceKey : noopSubscribe,
    contextSourceKey === null
      ? getCurrentClientSummarySourceKey
      : () => contextSourceKey,
    contextSourceKey === null
      ? getCurrentClientSummarySourceKey
      : () => contextSourceKey,
  );
}

export function setCurrentClientSummarySourceKey(
  key: ClientSummarySourceKey,
): void {
  if (key === currentClientSummarySourceKey) {
    return;
  }

  currentClientSummarySourceKey = key;
  for (const listener of Array.from(currentSourceKeyListeners)) {
    listener();
  }
}

export function resetClientSummarySourceKeyForTests(): void {
  currentClientSummarySourceKey = LOCAL_CLIENT_SUMMARY_SOURCE_KEY;
  currentSourceKeyListeners.clear();
}
