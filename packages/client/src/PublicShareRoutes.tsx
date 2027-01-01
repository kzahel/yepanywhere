import { lazy } from "react";
import { Route, Routes } from "react-router-dom";
import { routeModule } from "./components/RouteModule";

const PublicSharePage = lazy(() =>
  import("./pages/PublicSharePage").then(({ PublicSharePage }) => ({
    default: PublicSharePage,
  })),
);
const PublicShareFilePage = lazy(() =>
  import("./pages/PublicShareFilePage").then(({ PublicShareFilePage }) => ({
    default: PublicShareFilePage,
  })),
);

/** Whether an app-relative path opens a public share rather than the app. */
export function isPublicSharePath(path: string): boolean {
  return /^(?:\/remote)?\/share\/[^/]/.test(path);
}

/**
 * Share links opened on the server that holds the share. Their reader need
 * not be signed in to it, so these pages stand in for the app, never inside.
 */
export function PublicShareRoutes() {
  return (
    <Routes>
      {["/share/:secret", "/remote/share/:secret"].map((path) => (
        <Route key={path} path={path}>
          <Route index element={routeModule(<PublicSharePage />)} />
          <Route path="file" element={routeModule(<PublicShareFilePage />)} />
        </Route>
      ))}
    </Routes>
  );
}
