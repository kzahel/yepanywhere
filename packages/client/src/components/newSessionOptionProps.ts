import type { useNewSessionOptions } from "../hooks/useNewSessionOptions";
import type { NewSessionOptionLabels } from "../lib/newSessionOptionLabels";
import type { getSessionDefaultControlCopy } from "../lib/sessionDefaultControlCopy";

/** What every section of the New Session options panel is drawn from. */
export interface NewSessionOptionProps {
  options: ReturnType<typeof useNewSessionOptions>;
  copy: ReturnType<typeof getSessionDefaultControlCopy>;
  labels: NewSessionOptionLabels;
  isStarting: boolean;
  showOptionCaptions: boolean;
}
