import { useMemo, useState } from "react";
import {
  fleetCardOrder,
  type FleetTreeSections,
  keepFleetCardOrder,
} from "../lib/fleetInboxHierarchy";

/** `sections`, its cards kept in the order shown until `orderKey` changes. */
export function useStableFleetCards(
  sections: FleetTreeSections,
  orderKey: string,
): FleetTreeSections {
  const [shown, setShown] = useState(() => ({
    orderKey,
    order: fleetCardOrder(sections),
  }));
  const ordered = useMemo(
    () =>
      shown.orderKey === orderKey
        ? keepFleetCardOrder(shown.order, sections)
        : sections,
    [shown, orderKey, sections],
  );
  const order = fleetCardOrder(ordered);
  // The next order depends on this one, so it is state. Setting it here rather
  // than in an effect never paints a card out of place, and it settles at once:
  // applying an order to the cards it came from changes nothing.
  if (
    shown.orderKey !== orderKey ||
    JSON.stringify(shown.order) !== JSON.stringify(order)
  )
    setShown({ orderKey, order });
  return ordered;
}
