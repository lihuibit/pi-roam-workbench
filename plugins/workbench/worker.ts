// The worker facet (one per Bot session): PR-4 lands here — memory
// injection in `beforeRequest`, automatic-compaction off, and the
// Session Steward hooks. PR-3 is a minimal skeleton only.
import { defineFacet } from "./host.ts";

export default defineFacet((_host, _self) => {});
