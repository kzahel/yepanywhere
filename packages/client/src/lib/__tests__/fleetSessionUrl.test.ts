import { describe, expect, it } from "vitest";
import {
  type FleetViewer,
  fleetHostBaseUrl,
  fleetSessionLink,
  peerLauncherUrl,
} from "../fleetSessionUrl";

const direct: FleetViewer = {
  basePath: "",
  origin: "http://hub.lan:3400",
  servesRelayRoutes: false,
};
const relay: FleetViewer = {
  basePath: "/-/relay/hub",
  origin: "https://app.example",
  servesRelayRoutes: true,
  browserPath: (path) => `/remote${path}`,
};
const session = { projectId: "proj/a", sessionId: "s 1" };
const both = { relayUsername: "gym", directUrl: "http://gym.lan:3400" };

describe("fleetSessionLink", () => {
  it("keeps a session on the viewed server in the app", () => {
    expect(fleetSessionLink(session, { local: true }, direct)).toEqual({
      kind: "local",
      to: "/projects/proj%2Fa/sessions/s%201",
    });
    // The relay base path carries over, and the peer hints are not consulted.
    expect(
      fleetSessionLink(session, { local: true, webTarget: both }, relay),
    ).toEqual({
      kind: "local",
      to: "/-/relay/hub/projects/proj%2Fa/sessions/s%201",
    });
  });

  it("opens a peer through the relay when the hub is viewed over it", () => {
    expect(
      fleetSessionLink(session, { local: false, webTarget: both }, relay),
    ).toEqual({
      kind: "external",
      href: "https://app.example/remote/-/relay/gym/projects/proj%2Fa/sessions/s%201",
    });
    expect(
      fleetSessionLink(
        session,
        { local: false, webTarget: { directUrl: "https://gym.example/" } },
        relay,
      ),
    ).toEqual({
      kind: "external",
      href: "https://gym.example/projects/proj%2Fa/sessions/s%201",
    });
  });

  it("opens a peer directly when the hub is viewed directly", () => {
    expect(
      fleetSessionLink(session, { local: false, webTarget: both }, direct),
    ).toEqual({
      kind: "external",
      href: "http://gym.lan:3400/projects/proj%2Fa/sessions/s%201",
    });
  });

  it("uses a relay route from a direct view only where one is served", () => {
    const relayOnly = { local: false, webTarget: { relayUsername: "gym" } };
    expect(fleetSessionLink(session, relayOnly, direct)).toEqual({
      kind: "none",
    });
    expect(
      fleetSessionLink(session, relayOnly, {
        ...direct,
        origin: "https://app.example",
        servesRelayRoutes: true,
      }),
    ).toEqual({
      kind: "external",
      href: "https://app.example/-/relay/gym/projects/proj%2Fa/sessions/s%201",
    });
  });

  it("links nowhere without a usable address", () => {
    for (const webTarget of [
      undefined,
      {},
      { directUrl: "javascript:alert(1)" },
      { directUrl: "not a url" },
      { relayUsername: ".." },
      { relayUsername: "../../login" },
    ]) {
      expect(
        fleetSessionLink(session, { local: false, webTarget }, relay),
      ).toEqual({ kind: "none" });
    }
    // A host the snapshot no longer lists is not assumed to be this server.
    expect(fleetSessionLink(session, undefined, direct)).toEqual({
      kind: "none",
    });
  });
});

describe("peer launcher addresses", () => {
  it("opens the launching server's Inbox, lacking the session's project", () => {
    expect(peerLauncherUrl({ sessionId: "s1", ...both }, direct)).toBe(
      "http://gym.lan:3400/inbox",
    );
    expect(peerLauncherUrl({ sessionId: "s1", ...both }, relay)).toBe(
      "https://app.example/remote/-/relay/gym/inbox",
    );
  });

  it("opens the session itself once its project is known", () => {
    expect(
      peerLauncherUrl({ sessionId: "s1", projectId: "p", ...both }, direct),
    ).toBe("http://gym.lan:3400/projects/p/sessions/s1");
  });

  it("never lets a relay name leave the relay route", () => {
    expect(
      peerLauncherUrl({ sessionId: "s1", relayUsername: ".." }, relay),
    ).toBeNull();
    // The direct address still stands on its own.
    expect(fleetHostBaseUrl({ ...both, relayUsername: ".." }, relay)).toBe(
      "http://gym.lan:3400",
    );
  });

  it("has no address without a route hint", () => {
    expect(peerLauncherUrl({ sessionId: "s1" }, relay)).toBeNull();
    expect(fleetHostBaseUrl(undefined, direct)).toBeNull();
  });
});
