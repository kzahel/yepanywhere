/**
 * Static interactive demo entry (yepanywhere.com/demo/).
 *
 * Mounts the real client routes over an in-browser transport. Routing uses
 * the URL hash: GitHub Pages serves /demo/index.html for /demo/ itself, and
 * its root 404 page belongs to /remote/, so a path-based demo route would load
 * the wrong application on refresh.
 */
// Must run first: client modules read storage while they load.
import { clearDemoStorage, demoStorageIsolated } from "./demoStorage";
import { lazy } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { RouteModule, routeModule } from "../components/RouteModule";
import { ConfirmDialogHost } from "../components/ui/ConfirmDialog";
import { TooltipLayer } from "../components/ui/TooltipLayer";
import { initializeContentMaxWidth } from "../hooks/useContentMaxWidth";
import { initializeFontSize } from "../hooks/useFontSize";
import { initializeOutputAppearance } from "../hooks/useOutputAppearance";
import { initializeSidebarSpacing } from "../hooks/useSidebarSpacing";
import { initializeTabSize } from "../hooks/useTabSize";
import { initializeTheme } from "../hooks/useTheme";
import { initializeTooltipAppearance } from "../hooks/useTooltipAppearance";
import { I18nProvider } from "../i18n";
import { installModifierChordTracking } from "../lib/modifierChords";
import { initializeUnicodeProseMath } from "../lib/unicodeProseMath";
import "../styles/purposeGlobals";
import { DemoBanner } from "./DemoBanner";
import { type DemoFixture, DemoWorkspace } from "./demoWorkspace";

const NavigationLayout = lazy(() =>
  import("../layouts").then(({ NavigationLayout }) => ({
    default: NavigationLayout,
  })),
);
const SessionDomLingerRouteMarker = lazy(() =>
  import("../layouts").then(({ SessionDomLingerRouteMarker }) => ({
    default: SessionDomLingerRouteMarker,
  })),
);
const SessionPage = lazy(() =>
  import("../pages/SessionPage").then(({ SessionPage }) => ({
    default: SessionPage,
  })),
);
const InboxPage = lazy(() =>
  import("../pages/InboxPage").then(({ InboxPage }) => ({
    default: InboxPage,
  })),
);
const ProjectsPage = lazy(() =>
  import("../pages/ProjectsPage").then(({ ProjectsPage }) => ({
    default: ProjectsPage,
  })),
);
const ProjectSessionsRedirect = lazy(() =>
  import("../pages/ProjectSessionsRedirect").then(
    ({ ProjectSessionsRedirect }) => ({ default: ProjectSessionsRedirect }),
  ),
);
const GlobalSessionsPage = lazy(() =>
  import("../pages/GlobalSessionsPage").then(({ GlobalSessionsPage }) => ({
    default: GlobalSessionsPage,
  })),
);
const GitStatusPage = lazy(() =>
  import("../pages/GitStatusPage").then(({ GitStatusPage }) => ({
    default: GitStatusPage,
  })),
);
const NewSessionPage = lazy(() =>
  import("../pages/NewSessionPage").then(({ NewSessionPage }) => ({
    default: NewSessionPage,
  })),
);
const FilePage = lazy(() =>
  import("../pages/FilePage").then(({ FilePage }) => ({ default: FilePage })),
);
const ProviderChildSessionPage = lazy(() =>
  import("../pages/ProviderChildSessionPage").then(
    ({ ProviderChildSessionPage }) => ({ default: ProviderChildSessionPage }),
  ),
);
const SettingsLayout = lazy(() =>
  import("../pages/settings").then(({ SettingsLayout }) => ({
    default: SettingsLayout,
  })),
);

/** A full reload is the cleanest reset: every cache restarts with the fixture. */
function resetDemo(): void {
  clearDemoStorage();
  window.location.hash = "/inbox";
  window.location.reload();
}

/** Boots the client over the in-browser demo workspace. */
function startDemo(rootElement: HTMLElement): void {
  installModifierChordTracking();
  initializeTheme();
  initializeFontSize();
  initializeSidebarSpacing();
  initializeOutputAppearance();
  initializeTabSize();
  initializeContentMaxWidth();
  initializeTooltipAppearance();
  initializeUnicodeProseMath();

  void Promise.all([
    import("./fixtures/workspace.json"),
    import("./DemoApp"),
  ]).then(([{ default: fixture }, { DemoApp }]) => {
    const workspace = new DemoWorkspace(fixture as unknown as DemoFixture);
    // A page leaving (or entering the back/forward cache) stops playback; a
    // page restored from that cache starts over, as a reload would.
    window.addEventListener("pagehide", () => workspace.dispose());
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) window.location.reload();
    });
    createRoot(rootElement).render(
      <>
        <TooltipLayer />
        <HashRouter>
          <I18nProvider>
            <ConfirmDialogHost />
            <DemoApp workspace={workspace}>
              <Routes>
                <Route index element={<Navigate to="/inbox" replace />} />
                <Route
                  element={
                    <RouteModule>
                      <NavigationLayout
                        banner={<DemoBanner onReset={resetDemo} />}
                        sessionElement={(
                          route,
                          { parked, progressiveRenderPauseSignal },
                        ) => (
                          <RouteModule key={route.key}>
                            <SessionPage
                              projectId={route.projectId}
                              sessionId={route.sessionId}
                              routeLocation={route.location}
                              isDomLingerParked={parked}
                              progressiveRenderPauseSignal={
                                progressiveRenderPauseSignal
                              }
                            />
                          </RouteModule>
                        )}
                      />
                    </RouteModule>
                  }
                >
                  <Route path="inbox" element={routeModule(<InboxPage />)} />
                  <Route
                    path="projects"
                    element={routeModule(<ProjectsPage />)}
                  />
                  <Route
                    path="projects/:projectId"
                    element={routeModule(<ProjectSessionsRedirect />)}
                  />
                  <Route
                    path="sessions"
                    element={routeModule(<GlobalSessionsPage />)}
                  />
                  <Route
                    path="git-status"
                    element={routeModule(<GitStatusPage />)}
                  />
                  <Route
                    path="new-session"
                    element={routeModule(<NewSessionPage />)}
                  />
                  <Route
                    path="settings"
                    element={routeModule(<SettingsLayout />)}
                  />
                  <Route
                    path="settings/:category"
                    element={routeModule(<SettingsLayout />)}
                  />
                  <Route
                    path="projects/:projectId/file"
                    element={routeModule(<FilePage />)}
                  />
                  <Route
                    path="projects/:projectId/sessions/:sessionId"
                    element={routeModule(<SessionDomLingerRouteMarker />)}
                  />
                  <Route
                    path="projects/:projectId/sessions/:sessionId/agents/:agentId"
                    element={routeModule(<ProviderChildSessionPage />)}
                  />
                </Route>
                <Route path="*" element={<Navigate to="/inbox" replace />} />
              </Routes>
            </DemoApp>
          </I18nProvider>
        </HashRouter>
      </>,
    );
  });
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Root element not found");
if (demoStorageIsolated) {
  startDemo(rootElement);
} else {
  // Without its own storage the demo could change the hosted client's saved
  // hosts and preferences on this origin, so it explains and stops instead.
  const notice = document.getElementById("demo-unavailable");
  if (notice) notice.hidden = false;
}
