// Real-peer resolution for the web facet (PR-6).
//
// `web.tsx` must type-check and test standalone — no
// `@earendil-works/pi-roam` and no React installed — while in a real
// Pi 1.11.0 page it must contribute to the REAL registries
// (`CodingRailSections` from `/v1/web/coding`, `SessionParts` from
// `/v1/web/transcript`, declared commands via `command()` from
// `/v1/web`), or real chord `setUp`/`contractData` refuse it. The
// established pattern of this plugin (see `contract.ts` /
// `piroam-host.ts`) is followed exactly: statically import the peer
// modules (the only shape Pi Roam 1.11.0's `buildFacet` admits —
// host packages externalized, published API files inlined, facets
// declaring synchronously with no top-level await) and keep whatever
// real tokens/helpers loaded; standalone tests resolve the same
// specifiers to a marked stub (see `test-support/peer-stub/`), which
// `realPeerModule` reports as absent, so anything missing falls back
// to a marked structural token shared by name+version (the same
// fallback `host.ts` uses for `SessionHarness` & friends).
//
// Element creation follows the same rule: the host's React
// `createElement` when `react` resolves, else a plain descriptor
// factory — the presentational components in `ui.ts` are written
// against the factory, never JSX, so headless tests can assert the
// exact tree a browser would draw.

import * as v1Module from "@earendil-works/pi-roam/v1";
import * as codingModule from "@earendil-works/pi-roam/v1/web/coding";
import * as filesModule from "@earendil-works/pi-roam/v1/web/files";
import * as sessionsModule from "@earendil-works/pi-roam/v1/web/sessions";
import * as terminalsModule from "@earendil-works/pi-roam/v1/web/terminals";
import * as transcriptModule from "@earendil-works/pi-roam/v1/web/transcript";
import * as webModule from "@earendil-works/pi-roam/v1/web";
import * as reactModule from "react";
import { createRegistryToken } from "./host.ts";
import { messages, type MessageKey } from "./messages.ts";
import { piRoamPeer, realPeerModule } from "./contract.ts";
import { workbenchPlugin } from "./plugin.ts";

/** Creates one element: React's `createElement` in a page, a descriptor headlessly. */
export type ElementFactory = (
  type: unknown,
  props: Record<string, unknown> | null,
  ...children: unknown[]
) => unknown;

/** Headless element factory: `{ type, props, children }` descriptors tests can walk. */
export const descriptorElementFactory: ElementFactory = (type, props, ...children) => ({
  type,
  props: props ?? {},
  children,
});

const v1Peer = realPeerModule(v1Module);
const codingPeer = realPeerModule(codingModule);
const filesPeer = realPeerModule(filesModule);
const sessionsPeer = realPeerModule(sessionsModule);
const terminalsPeer = realPeerModule(terminalsModule);
const transcriptPeer = realPeerModule(transcriptModule);
const webPeerModule = realPeerModule(webModule);
const reactPeer = realPeerModule(reactModule);

/** The real `CodingRailSections` registry, when the peer web modules loaded. */
export const realCodingRailSections: unknown = codingPeer?.["CodingRailSections"];

/** The real `SessionParts` registry, when the peer web modules loaded. */
export const realSessionParts: unknown = transcriptPeer?.["SessionParts"];

/** The real `Commands` registry, when the peer web modules loaded. */
export const realCommandsRegistry: unknown = webPeerModule?.["Commands"];

/** Headless fallback for `codingPlugin.registry("rail-sections", v1)` — same name+version. */
export const FallbackCodingRailSections = createRegistryToken<unknown>("pi.coding.rail-sections", 1);

/** Headless fallback for `transcriptPlugin.registry("session-parts", v1)` — same name+version. */
export const FallbackSessionParts = createRegistryToken<unknown>("pi.transcript.session-parts", 1);

/** Headless fallback for the page's declared-commands registry (`pi.command-declarations`, v1). */
export const FallbackCommands = createRegistryToken<unknown>("pi.command-declarations", 1);

/**
 * The real `Translations` registry (`chord.translations`, v1), when the
 * peer `/v1` module loaded. Verified present in both Pi Roam 1.10.0
 * (`@earendil-works/p4/v1`, re-exported from chord) and 1.11.0
 * (`@earendil-works/pi-roam/v1`): plugins contribute their catalogs with
 * `self.contribute(Translations, catalog.translations)`, so message
 * titles render in the active language instead of showing raw keys.
 */
export const realTranslations: unknown = v1Peer?.["Translations"];

/** Headless fallback for the `Translations` registry — same name+version (`chord.translations`, v1). */
export const FallbackTranslations = createRegistryToken<unknown>("chord.translations", 1);

/** Headless fallback destination for `pageHold` contributions. */
export const FallbackPageHold = createRegistryToken<unknown>(workbenchPlugin.id("page-hold"), 1);

/** The `CodingRailSections` token contributions use: real peer when present, fallback otherwise. */
export const CodingRailSectionsToken: unknown = realCodingRailSections ?? FallbackCodingRailSections;

/** The `SessionParts` token contributions use: real peer when present, fallback otherwise. */
export const SessionPartsToken: unknown = realSessionParts ?? FallbackSessionParts;

/** The declared-commands registry token (fallback path of `commandFn`). */
export const CommandsToken: unknown = realCommandsRegistry ?? FallbackCommands;

/** The `Translations` registry token contributions use: real peer when present, fallback otherwise. */
export const TranslationsToken: unknown = realTranslations ?? FallbackTranslations;

/** Alias of {@link TranslationsToken}: the registry `registerWorkbenchWeb` contributes catalogs to. */
export const Translations: unknown = TranslationsToken;

/** True when the real peer web modules loaded (contributions use real chord tokens). */
export const webPeerLoaded: boolean =
  realCodingRailSections !== undefined && realSessionParts !== undefined;

/** The peer's `useCommand` hook, when loaded (browser only; wrappers call it there). */
export const realUseCommand: ((cmd: unknown, handler: unknown) => void) | undefined =
  typeof webPeerModule?.["useCommand"] === "function"
    ? (webPeerModule["useCommand"] as (cmd: unknown, handler: unknown) => void)
    : undefined;

/** The peer's `useHeld` hook, when loaded (browser only; wrappers call it there). */
export const realUseHeld: ((...args: unknown[]) => unknown) | undefined =
  typeof webPeerModule?.["useHeld"] === "function"
    ? (webPeerModule["useHeld"] as (...args: unknown[]) => unknown)
    : undefined;

/**
 * The peer transcript module's `sidePart` entry builder, when loaded
 * (Pi Roam 1.11.0 `/v1/web/transcript`: builds a `slot: "side"`
 * `SessionPart` from `{ token, title, icon, component, commands? }` —
 * verified against `plugins/transcript/contract.web.ts` and the files/
 * debug/vcs plugins' registrations). Member call on the peer module
 * namespace (`this` preserved) via {@link buildSidePartEntry}.
 */
export const realSidePartEntryBuilder: ((entry: unknown) => unknown) | undefined =
  typeof transcriptPeer?.["sidePart"] === "function"
    ? (transcriptPeer["sidePart"] as (entry: unknown) => unknown)
    : undefined;

/** The real `ComposerParts` registry, when the peer web modules loaded. */
export const realComposerParts: unknown = transcriptPeer?.["ComposerParts"];

/** Headless fallback for `transcriptPlugin.registry("composer-parts", v1)` — same name+version. */
export const FallbackComposerParts = createRegistryToken<unknown>("pi.transcript.composer-parts", 1);

/** The `ComposerParts` token contributions use: real peer when present, fallback otherwise. */
export const ComposerPartsToken: unknown = realComposerParts ?? FallbackComposerParts;

/**
 * This plugin's side-entry token (`<plugin>.memory`): a
 * `SidePartToken<undefined>` is structurally just `{ part }` (the
 * value type is phantom), so the same object serves the real
 * `sidePart` builder and `useSessionSide().open(token)`.
 */
export const WorkbenchMemorySideToken: { readonly part: string } = {
  part: workbenchPlugin.id("memory"),
};

/**
 * The side entry's icon: the peer's `MenuBookIcon` (a book — the
 * memory pane) when the web peer loaded, else a null-drawing component
 * (headless only; tests assert shapes, never pixels).
 */
export const WorkbenchSideIcon: unknown =
  typeof webPeerModule?.["MenuBookIcon"] === "function" ||
  (typeof webPeerModule?.["MenuBookIcon"] === "object" && webPeerModule?.["MenuBookIcon"] !== null)
    ? webPeerModule["MenuBookIcon"]
    : () => null;

/** What a side entry needs, before the host's `sidePart` builder shapes it. */
export interface WorkbenchSideEntryInput {
  /** The entry's token (`WorkbenchMemorySideToken`). */
  readonly token: { readonly part: string };
  /** Tab/menu title (`MessageData` from the catalog, or a plain string headlessly). */
  readonly title: unknown;
  /** The entry's icon component. */
  readonly icon: unknown;
  /** The entry component: receives `{ session, conversation, route }` via the real builder. */
  readonly component: unknown;
  /** Command handlers component: receives `{ session, conversation, open }`; mounts `useCommand`. */
  readonly commands?: unknown;
  /** Where it opens the first time (default `beside`). */
  readonly placement?: "beside" | "below" | "grouped" | undefined;
  /** How it opens (default `menu`: offered in the area's "+" menu). */
  readonly opens?: "menu" | "open" | undefined;
}

/**
 * Build this plugin's `slot: "side"` `SessionPart` exactly as the
 * peer's `sidePart` does: with the real peer loaded, member-call the
 * real builder on the transcript module namespace; headlessly, a
 * structural twin with the identical output shape (the host-shaped
 * `commands` wrapper included: `{ session, conversation, side }` →
 * `{ session, conversation, open }`, mirroring `sidePart`'s own
 * `HostedCommands`).
 */
export function buildSidePartEntry(entry: WorkbenchSideEntryInput): unknown {
  if (realSidePartEntryBuilder !== undefined) {
    // Member call on the peer module namespace (`this` preserved).
    return (transcriptPeer as { sidePart: (input: unknown) => unknown })["sidePart"](entry);
  }
  const commands =
    entry.commands === undefined
      ? undefined
      : ({ session, conversation, side }: { session: unknown; conversation: unknown; side: { open: (token: unknown, value?: unknown, options?: unknown) => void } }) =>
          elementFactory(entry.commands, {
            session,
            conversation,
            open: (value?: unknown, options?: unknown) => side.open(entry.token, value, options),
          });
  return {
    slot: "side",
    part: entry.token.part,
    title: entry.title,
    icon: entry.icon,
    component: entry.component,
    pieceOf: () => [] as readonly string[],
    placement: entry.placement ?? "beside",
    opens: entry.opens ?? "menu",
    tabs: "one",
    tabTitle: () => undefined,
    keepMounted: false,
    ...(commands === undefined ? {} : { commands }),
  };
}

/** The peer transcript module's `composerPart` registrar, when loaded. */
export const realComposerPartFn: ((self: WebContributeSelf, part: unknown) => void) | undefined =
  typeof transcriptPeer?.["composerPart"] === "function"
    ? (transcriptPeer["composerPart"] as (self: WebContributeSelf, part: unknown) => void)
    : undefined;

/** Per-self fallback composer-parts collections (see `registerComposerPart`). */
const fallbackComposerPartCollections = new WeakMap<object, unknown[]>();

/**
 * Contribute one `ComposerParts` entry exactly as the peer's
 * `composerPart()` does; headlessly it collects into the fallback
 * token under the same name+version (one growing contribution per
 * facet setup, chord `collect` semantics, as `registerWebCommand`).
 */
export function registerComposerPart(self: WebContributeSelf, part: unknown): void {
  if (realComposerPartFn !== undefined) {
    // Member call on the peer module namespace (`this` preserved).
    (transcriptPeer as { composerPart: (s: unknown, p: unknown) => void })["composerPart"](self, part);
    return;
  }
  let collected = fallbackComposerPartCollections.get(self);
  if (collected === undefined) {
    collected = [];
    fallbackComposerPartCollections.set(self, collected);
    self.contribute(ComposerPartsToken, collected);
  }
  collected.push(part);
}

/** The peer's `useSessionSide` hook, when loaded (composer badge wrapper only). */
export const realUseSessionSide: (() => { open: (token: unknown, value?: unknown, options?: unknown) => void } | undefined) | undefined =
  typeof transcriptPeer?.["useSessionSide"] === "function"
    ? (transcriptPeer["useSessionSide"] as () => { open: (token: unknown, value?: unknown, options?: unknown) => void } | undefined)
    : undefined;

/** The peer's `useLinks` hook, when loaded (browser only; wrappers call it there). */
export const realUseLinks: (() => unknown) | undefined =
  typeof webPeerModule?.["useLinks"] === "function"
    ? (webPeerModule["useLinks"] as () => unknown)
    : undefined;

/** The element factory: the host page's React when present, descriptors headlessly. */
export const elementFactory: ElementFactory =
  typeof reactPeer?.["createElement"] === "function"
    ? (reactPeer["createElement"] as ElementFactory)
    : descriptorElementFactory;

/** React's `useContext` when the host React loaded (wrappers only). */
export const realUseContext: ((context: unknown) => unknown) | undefined =
  typeof reactPeer?.["useContext"] === "function"
    ? (reactPeer["useContext"] as (context: unknown) => unknown)
    : undefined;

/**
 * Headless stand-in for the standalone-app context provider (descriptor
 * tests never invoke function components; a real React page always has
 * `createContext`).
 */
export function FallbackStandaloneProvider(props: { children?: unknown }): unknown {
  return props?.children ?? null;
}

/**
 * Whether the mounting surface is the standalone Workbench App (QA round
 * 2): inside it, the Coding App's Bot header item, memory side pane and
 * composer badge must NOT mount — the app's own right inspector already
 * shows that state, and the placed `SessionFrame` would otherwise crush
 * the transcript with duplicate panels. Provided `true` only by
 * `WorkbenchAppWrapper`; `false` (default) in the Coding App, where all
 * three wrappers render normally. Created once from the host React
 * (member call, `this` preserved); headlessly a structural fallback.
 */
export const WorkbenchStandaloneContext: { Provider: unknown } = ((): { Provider: unknown } => {
  const createContext = (reactPeer as { createContext?: unknown } | undefined)?.createContext;
  if (typeof createContext === "function") {
    const created = (reactPeer as { createContext: (value: boolean) => unknown }).createContext(false) as {
      Provider?: unknown;
    } | null;
    if (created !== null && typeof created === "object" && "Provider" in created) {
      return { Provider: created.Provider };
    }
  }
  return { Provider: FallbackStandaloneProvider };
})();

/** The standalone context's provider component (see above). */
export const WorkbenchStandaloneProvider: unknown = WorkbenchStandaloneContext.Provider;

/** React's `useState`/`useEffect` when the host React loaded (wrappers only). */
export const reactHooks: {
  useState?: (initial: unknown) => [unknown, (next: unknown) => void];
  useEffect?: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
} = {
  ...(typeof reactPeer?.["useState"] === "function"
    ? { useState: reactPeer["useState"] as (initial: unknown) => [unknown, (next: unknown) => void] }
    : {}),
  ...(typeof reactPeer?.["useEffect"] === "function"
    ? { useEffect: reactPeer["useEffect"] as (run: () => void | (() => void), deps?: readonly unknown[]) => void }
    : {}),
};

/**
 * The plugin's message catalog as Pi Roam's maker builds it
 * (`plugin("lihui.workbench").messages({ en, zh })` — chord
 * `defineMessages` under namespace `lihui.workbench`): `message(key)`
 * makes `MessageData` for titles, and `translations` is the catalog
 * list a facet contributes to the `Translations` registry. The shape
 * is identical in Pi Roam 1.10.0 and 1.11.0 (both re-export chord's
 * `defineMessages`/`Translations` from `/v1`); checked structurally
 * here so a peer without it falls back cleanly.
 */
export interface WorkbenchMessageCatalog {
  /** Build one `MessageData` title from a catalog key. */
  message: (key: string) => unknown;
  /** The catalog entries to contribute to `Translations`. */
  translations: unknown;
  /** The catalog namespace (`lihui.workbench`), when the maker reports it. */
  namespace?: string | undefined;
}

function makeWorkbenchCatalog(): WorkbenchMessageCatalog | null {
  const maker = piRoamPeer?.plugin("lihui.workbench") as
    | {
        messages?: (catalogs: unknown) => {
          message?: (k: string) => unknown;
          translations?: unknown;
          namespace?: unknown;
        };
      }
    | undefined;
  if (typeof maker?.messages !== "function") return null;
  try {
    const catalog = maker.messages(messages);
    if (typeof catalog?.message !== "function") return null;
    if (!Array.isArray(catalog.translations) || catalog.translations.length === 0) return null;
    return {
      message: catalog.message,
      translations: catalog.translations,
      ...(typeof catalog.namespace === "string" ? { namespace: catalog.namespace } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The singleton message catalog, built once at module load (never
 * rebuilt per lookup — recreating `maker.messages(messages)` on every
 * title call would re-declare the same catalog). `null` headlessly
 * (standalone tests resolve the peer to the marked stub), where
 * {@link workbenchTranslations} falls back to the structural payload.
 */
export const workbenchCatalog: WorkbenchMessageCatalog | null = makeWorkbenchCatalog();

/**
 * Headless stand-in for `catalog.translations`, mirroring chord's
 * `defineMessages` output shape: one entry per locale under namespace
 * `lihui.workbench`, the first carrying the declaration (namespace,
 * per-locale catalog map, and the first catalog) the host index keeps
 * for `renderMessage`.
 */
export const fallbackTranslations: readonly Record<string, unknown>[] = [
  {
    namespace: "lihui.workbench",
    locale: "en",
    messages: messages.en,
    declaration: {
      namespace: "lihui.workbench",
      own: new Map<string, unknown>([
        ["en", messages.en],
        ["zh", messages.zh],
      ]),
      first: messages.en,
    },
  },
  { namespace: "lihui.workbench", locale: "zh", messages: messages.zh },
];

/**
 * The catalog entries `registerWorkbenchWeb` contributes to the
 * `Translations` registry: the real maker's `catalog.translations`
 * when the peer loaded, else the structural fallback payload above.
 * Contributing this is what makes Pi Roam render the Chinese titles
 * (e.g. `工作台`, `新建工作区 / 新建 Bot`) instead of raw catalog keys
 * (`workbenchSection`, `newWorkspaceBot`) in the sidebar and Cmd+K.
 */
export const workbenchTranslations: unknown = workbenchCatalog?.translations ?? fallbackTranslations;

/**
 * A command/section title for `key`: the singleton catalog's
 * `MessageData` when the peer is present, else the Chinese string
 * (the UI requirements name the palette entries in Chinese; English
 * ships in the same catalog).
 */
export function webMessageTitle(key: MessageKey): unknown {
  if (workbenchCatalog !== null) {
    try {
      return workbenchCatalog.message(key);
    } catch {
      // fall through to the plain string below
    }
  }
  return messages.zh[key];
}

/** What a facet self must offer for registration (structural subset). */
export interface WebContributeSelf {
  contribute(token: unknown, value: unknown): void;
}

/**
 * Per-self fallback command collections (see `registerWebCommand`).
 * Keyed weakly so facet setups stay collectable after they run.
 */
const fallbackCommandCollections = new WeakMap<object, unknown[]>();

/**
 * Declare one command exactly as the peer's `command()` does.
 * With the peer loaded this is the real registrar (collects into the
 * real `Commands` registry); headlessly — and on Pi Roam 1.10.0,
 * whose web API has no `command()` yet — it collects into the
 * fallback token under the same name+version, replicating chord's
 * `collect` semantics: one contribution per facet setup whose array
 * keeps growing, because real chord `setUp` refuses a second
 * contribution to the same registry from one facet.
 */
export function registerWebCommand(self: WebContributeSelf, cmd: unknown): void {
  if (webPeerModule && typeof webPeerModule["command"] === "function") {
    // Member call on the peer module namespace (`this` preserved).
    (webPeerModule as { command: (s: unknown, c: unknown) => void })["command"](self, cmd);
    return;
  }
  let collected = fallbackCommandCollections.get(self);
  if (collected === undefined) {
    collected = [];
    fallbackCommandCollections.set(self, collected);
    self.contribute(CommandsToken, collected);
  }
  collected.push(cmd);
}

/**
 * Contribute this plugin's catalogs to the `Translations` registry
 * (`chord.translations`, v1) — real peer token when loaded, the marked
 * same-name+version fallback headlessly.
 */
export function registerTranslations(self: WebContributeSelf, payload: unknown = workbenchTranslations): void {
  self.contribute(TranslationsToken, payload);
}

// ---------------------------------------------------------------------------
// Standalone Workbench app (PR #10): `lihui.workbench.app` via the
// peer's `appView(self, { id, title, icon, component })` — the exact
// registration `plugins/coding/web.tsx` (Pi Roam 1.10.0 and 1.11.0)
// uses for `pi.coding.app`, minus `route`/`settingsPiece` (this app
// declares no address piece of its own) — plus the native session
// views the app's center embeds: the coding app's `SessionFrame`
// component token (`<SessionFrame session={id} />`, the placed
// frame other apps show sessions with), the composed `SessionParts`
// side entries for Terminals/Files (found by token part in the
// registry, rendered with the host props `sidePart`'s hosted
// component takes: `{ session, conversation, piece, onPiece }`),
// and `MainConversationOf` (how the transcript's own session view
// learns the main conversation key).
// ---------------------------------------------------------------------------

/** This plugin's standalone app id (`lihui.workbench.app`), via its maker. */
export const WorkbenchAppId: string = workbenchPlugin.id("app");

/** Headless fallback destination for `appView` registrations. */
export const FallbackAppView = createRegistryToken<unknown>(workbenchPlugin.id("app-view"), 1);

/** The peer's `appView` registrar, when the web peer loaded. */
export const realAppViewFn: ((self: WebContributeSelf, app: unknown) => void) | undefined =
  typeof webPeerModule?.["appView"] === "function"
    ? (webPeerModule["appView"] as (self: WebContributeSelf, app: unknown) => void)
    : undefined;

/**
 * Register the standalone Workbench app exactly as the peer's
 * `appView()` does (member call on the peer module namespace, `this`
 * preserved); headlessly it collects into the fallback token above.
 */
export function registerAppView(self: WebContributeSelf, app: unknown): void {
  if (realAppViewFn !== undefined) {
    (webPeerModule as { appView: (s: unknown, a: unknown) => void })["appView"](self, app);
    return;
  }
  self.contribute(FallbackAppView, [app]);
}

/** The real `SessionFrame` component token (`pi.coding.session-frame`), when loaded. */
export const realSessionFrame: unknown = codingPeer?.["SessionFrame"];

/** Headless fallback for the `SessionFrame` token contributions use. */
export const FallbackSessionFrame: { readonly part: string } = { part: "pi.coding.session-frame" };

/** The `SessionFrame` token the app wrapper embeds: real peer when present, fallback otherwise. */
export const SessionFrameToken: unknown = realSessionFrame ?? FallbackSessionFrame;

/** The Terminals side entry's part (`pi.terminals.pane`), from its token when loaded. */
export const TerminalsPanePart: string =
  typeof (terminalsPeer?.["TerminalsPane"] as { part?: unknown } | undefined)?.part === "string"
    ? ((terminalsPeer?.["TerminalsPane"] as { part: string }).part as string)
    : "pi.terminals.pane";

/** The Files side entry's part (`pi.files.pane`), from its token when loaded. */
export const FilesPanePart: string =
  typeof (filesPeer?.["FilesPane"] as { part?: unknown } | undefined)?.part === "string"
    ? ((filesPeer?.["FilesPane"] as { part: string }).part as string)
    : "pi.files.pane";

/** The peer's `MainConversationOf` component, when loaded (tells the main conversation key). */
export const realMainConversationOf: unknown = sessionsPeer?.["MainConversationOf"];

/** The peer's `useRegistry` hook, when loaded (browser only; wrappers call it there). */
export const realUseRegistry: ((token: unknown) => unknown) | undefined =
  typeof webPeerModule?.["useRegistry"] === "function"
    ? (webPeerModule["useRegistry"] as (token: unknown) => unknown)
    : undefined;

/**
 * The Pi Roam home address for the app's back button: the peer's
 * `homePath([], undefined)` when loaded, else `"/"` (home is always
 * the page root; see docs/apps.md, "Home (`/`)").
 */
export function workbenchHomeHref(): string {
  if (webPeerModule && typeof webPeerModule["homePath"] === "function") {
    try {
      // Member call on the peer module namespace (`this` preserved).
      const href = (webPeerModule as { homePath: (piece: readonly string[], app?: unknown) => unknown })[
        "homePath"
      ]([], undefined);
      if (typeof href === "string" && href.length > 0) return href;
    } catch {
      // fall through to the plain home root below
    }
  }
  return "/";
}

/** A peer icon component by export name, else a null-drawing stand-in (headless). */
export function workbenchWebIcon(name: string): unknown {
  const icon = webPeerModule?.[name];
  if (typeof icon === "function" || (typeof icon === "object" && icon !== null)) return icon;
  return () => null;
}

/** Mount one page-life component exactly as the peer's `pageHold()` does. */
export function registerPageHold(self: WebContributeSelf, component: unknown): void {
  if (webPeerModule && typeof webPeerModule["pageHold"] === "function") {
    // Member call on the peer module namespace (`this` preserved).
    (webPeerModule as { pageHold: (s: unknown, c: unknown) => void })["pageHold"](self, component);
    return;
  }
  self.contribute(FallbackPageHold, [component]);
}
