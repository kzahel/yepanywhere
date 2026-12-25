import type { PublicShareDelegationMember } from "@yep-anywhere/shared";
import { type ReactNode, createContext, useContext } from "react";
import type { To } from "react-router-dom";

export interface PublicShareDelegationValue {
  members: readonly PublicShareDelegationMember[];
  /** The member whose transcript the content belongs to. */
  currentKey: string;
  /** Where to read a member; null unless the share includes it. */
  memberLink: (key: string) => To | null;
}

const PublicShareDelegationContext =
  createContext<PublicShareDelegationValue | null>(null);

/** Tells a shared transcript which of its handoffs the viewer may follow. */
export function PublicShareDelegationProvider({
  value,
  children,
}: {
  value: PublicShareDelegationValue | null;
  children: ReactNode;
}) {
  return (
    <PublicShareDelegationContext.Provider value={value}>
      {children}
    </PublicShareDelegationContext.Provider>
  );
}

/** Null outside a share, and in a share of one session. */
export function usePublicShareDelegation(): PublicShareDelegationValue | null {
  return useContext(PublicShareDelegationContext);
}
