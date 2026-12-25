// The web facet (one per tab): PR-6 lands here — the CodingRailSections
// workbench group, session-header parts, and commands. PR-3 is a minimal
// skeleton only, with no JSX or host UI imports yet.
import { defineFacet } from "./host.ts";

/** Placeholder view; PR-6 replaces it with the real workbench UI. */
export function WorkbenchPlaceholder(): null {
  return null;
}

export default defineFacet((_host, _self) => {});
