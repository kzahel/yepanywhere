import { createContext } from "react";

/** Subscription observations from the native login do not describe a routed session. */
export const RoutedSessionContext = createContext<{
  routerId?: string;
  accountId: string;
} | null>(null);
