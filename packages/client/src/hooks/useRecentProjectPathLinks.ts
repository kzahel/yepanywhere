import { useProjectPathLinkSettings } from "../contexts/ProjectPathLinkSettingsContext";
import { projectPathLinkStores } from "../lib/projectPathLinkPreferences";

const store = projectPathLinkStores.recentBasenames;

export const setRecentProjectPathLinksPreference = store.set;

export function useRecentProjectPathLinks() {
  const { projectPaths, recentBasenames } = useProjectPathLinkSettings();
  return {
    recentProjectPathLinksEnabled: projectPaths && recentBasenames,
    setRecentProjectPathLinksEnabled: store.set,
  };
}
