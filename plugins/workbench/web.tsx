// The web facet (one per browser tab): the workbench's additive UI
// for Pi Roam 1.11.0 — a `CodingRailSections` body group (workspaces
// with their Bots and execution sessions), a `SessionParts` header
// item shown only on Bot sessions (part/epoch/usage + the rollover
// button, plus the conventions and cognition panels), and the
// command-palette entries. Registration itself lives in `ui.ts`
// (`registerWorkbenchWeb`); the React wrappers with their hooks live
// in `web-wrappers.ts` (every hook at component top level, `useHeld`
// first); this file only wires the facet.
//
// Coexistence rule: nothing here registers or replaces the rail's
// own view — `pi-roam-threads` may replace it in the same sidebar
// while this facet's body group draws inside it.
//
// No JSX and no static host-package imports, by design (see
// `web-host.ts`): elements are built through the resolved element
// factory, so this file type-checks, loads, and registers headlessly
// as well as in a real page.

import { defineFacet } from "./host.ts";
import { registerWorkbenchWeb } from "./ui.ts";
import {
  CodingRailSectionsToken,
  SessionPartsToken,
  TranslationsToken,
  registerPageHold,
  registerWebCommand,
  webMessageTitle,
  workbenchTranslations,
} from "./web-host.ts";
import {
  BotSessionHeaderWrapper,
  WorkbenchCommandHoldWrapper,
  WorkbenchRailSectionWrapper,
} from "./web-wrappers.ts";

export { BotSessionHeaderWrapper, WorkbenchCommandHoldWrapper, WorkbenchRailSectionWrapper };

export default defineFacet((_host, self) => {
  registerWorkbenchWeb(self, {
    Translations: TranslationsToken,
    translations: workbenchTranslations,
    CodingRailSections: CodingRailSectionsToken,
    SessionParts: SessionPartsToken,
    commandFn: registerWebCommand,
    pageHoldFn: registerPageHold,
    titleFor: webMessageTitle,
    railSectionComponent: WorkbenchRailSectionWrapper,
    botHeaderComponent: BotSessionHeaderWrapper,
    commandHoldComponent: WorkbenchCommandHoldWrapper,
  });
});
