// @vitest-environment node
import { describe, expect, it } from "vitest";
import { getInitialRemoteRouteModuleKeys } from "../remoteRoutePreload";

describe("initial remote route preloading", () => {
  it("starts the complete canonical relay session path together", () => {
    expect(
      getInitialRemoteRouteModuleKeys(
        "/-/relay/host/projects/project-1/sessions/session-1",
        "/",
      ),
    ).toEqual([
      "remoteApp",
      "relayConnectionGate",
      "layouts",
      "sessionPage",
      "sessionCore",
    ]);
  });

  it("normalizes a deployed router base before selecting the session", () => {
    expect(
      getInitialRemoteRouteModuleKeys(
        "/remote/-/relay/host/projects/project-1/sessions/session-1",
        "/remote/",
      ),
    ).toContain("sessionCore");
  });

  it("loads the merged Inbox shell rather than the legacy relay redirect", () => {
    expect(getInitialRemoteRouteModuleKeys("/-/inbox", "/")).toEqual([
      "remoteApp",
      "multiHostInboxGate",
      "layouts",
      "multiHostInboxPage",
    ]);
  });

  it("keeps login and public share away from the session graph", () => {
    expect(getInitialRemoteRouteModuleKeys("/login", "/")).toEqual([
      "remoteApp",
      "hostPickerPage",
    ]);
    expect(getInitialRemoteRouteModuleKeys("/share/secret", "/")).toEqual([
      "publicSharePage",
    ]);
    expect(getInitialRemoteRouteModuleKeys("/share/secret/file", "/")).toEqual([
      "publicShareFilePage",
    ]);
  });

  it.each(["/", "/remote/"])(
    "selects New Session's complete startup path under base %s",
    (base) => {
      for (const suffix of ["new-session", "new-session/"]) {
        expect(
          getInitialRemoteRouteModuleKeys(`${base}${suffix}`, base),
        ).toEqual(["remoteApp", "layouts", "newSessionPage"]);
        expect(
          getInitialRemoteRouteModuleKeys(
            `${base}-/relay/host/${suffix}`,
            base,
          ),
        ).toEqual([
          "remoteApp",
          "relayConnectionGate",
          "layouts",
          "newSessionPage",
        ]);
      }
    },
  );

  it("selects ordinary authenticated leaf pages with the shared layout", () => {
    expect(
      getInitialRemoteRouteModuleKeys("/settings/appearance", "/"),
    ).toEqual(["remoteApp", "layouts", "settings"]);
    expect(
      getInitialRemoteRouteModuleKeys(
        "/-/relay/host/projects/project-1/file",
        "/",
      ),
    ).toEqual(["remoteApp", "relayConnectionGate", "layouts", "filePage"]);
  });

  it.each(["/", "/remote/"])(
    "preloads issue browsing under base %s",
    (base) => {
      expect(getInitialRemoteRouteModuleKeys(`${base}issues`, base)).toEqual([
        "remoteApp",
        "layouts",
        "issuesPage",
      ]);
      expect(
        getInitialRemoteRouteModuleKeys(`${base}-/relay/host/issues`, base),
      ).toEqual(["remoteApp", "relayConnectionGate", "layouts", "issuesPage"]);
    },
  );

  it.each(["media", "projects/project-1/media"])(
    "preloads the gallery for direct and relay %s routes",
    (path) => {
      expect(
        getInitialRemoteRouteModuleKeys(`/remote/${path}`, "/remote/"),
      ).toEqual(["remoteApp", "layouts", "mediaGalleryPage"]);
      expect(
        getInitialRemoteRouteModuleKeys(
          `/remote/-/relay/host/${path}`,
          "/remote/",
        ),
      ).toEqual([
        "remoteApp",
        "relayConnectionGate",
        "layouts",
        "mediaGalleryPage",
      ]);
    },
  );

  it("preloads the legacy redirect without the authenticated page graph", () => {
    expect(
      getInitialRemoteRouteModuleKeys("/old-host/projects/project-1", "/"),
    ).toEqual(["remoteApp", "legacyRelayRouteRedirect"]);
  });
});
