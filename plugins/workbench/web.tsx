// The web facet (one per browser tab): the workbench's additive UI
// for Pi Roam 1.11.0 — a `CodingRailSections` body group (workspaces
// with their Bots and execution sessions), `SessionParts` items
// shown only on Bot sessions (a header item for `placed` hosts, and
// the memory SIDE entry the Coding App actually renders — same
// wrapper: part/epoch/usage + rollover, plus conventions/cognition
// panels; its `commands` mount `Ctrl+K → Start new segment`), a
// `ComposerParts` badge pill, and the command-palette entries.
// Registration itself lives in `ui.ts`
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

import "./workbench-app.css";
import { defineFacet } from "./host.ts";
import { registerWorkbenchApp, registerWorkbenchWeb } from "./ui.ts";
import {
  buildSidePartEntry,
  CodingRailSectionsToken,
  registerAppView,
  registerComposerPart,
  SessionPartsToken,
  TranslationsToken,
  WorkbenchAppId,
  WorkbenchMemorySideToken,
  WorkbenchSideIcon,
  workbenchWebIcon,
  registerPageHold,
  registerWebCommand,
  webMessageTitle,
  workbenchTranslations,
} from "./web-host.ts";
import {
  BotComposerBadgeWrapper,
  BotSessionHeaderWrapper,
  BotSideCommandsWrapper,
  WorkbenchAppWrapper,
  WorkbenchCommandHoldWrapper,
  WorkbenchRailSectionWrapper,
} from "./web-wrappers.ts";

export {
  WorkbenchAppWrapper,
  BotComposerBadgeWrapper,
  BotSessionHeaderWrapper,
  BotSideCommandsWrapper,
  WorkbenchCommandHoldWrapper,
  WorkbenchRailSectionWrapper,
};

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
    // The Coding App never renders `slot: "header"` (`placed ===
    // false` there), so the memory side entry — same wrapper, built
    // by the host's real `sidePart` — is what mounts in a Bot chat,
    // its `commands` mounting Ctrl+K rollover via `SessionCommands`.
    botSideComponent: BotSessionHeaderWrapper,
    botSideCommandsComponent: BotSideCommandsWrapper,
    sidePartFactory: buildSidePartEntry,
    sideToken: WorkbenchMemorySideToken,
    sideIcon: WorkbenchSideIcon,
    composerBadgeComponent: BotComposerBadgeWrapper,
    composerPartFn: registerComposerPart,
  });
  // Standalone Workbench app (`lihui.workbench.app`): a Home-screen
  // card beside Coding through the official `appView` API. The
  // additive Coding App integration above stays untouched.
  registerWorkbenchApp(self, {
    appViewFn: registerAppView,
    appId: WorkbenchAppId,
    titleFor: webMessageTitle,
    icon: workbenchWebIcon("SmartToyIcon"),
    component: WorkbenchAppWrapper,
  });
});
