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

import * as codingModule from "@earendil-works/pi-roam/v1/web/coding";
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

const codingPeer = realPeerModule(codingModule);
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

/** Headless fallback destination for `pageHold` contributions. */
export const FallbackPageHold = createRegistryToken<unknown>(workbenchPlugin.id("page-hold"), 1);

/** The `CodingRailSections` token contributions use: real peer when present, fallback otherwise. */
export const CodingRailSectionsToken: unknown = realCodingRailSections ?? FallbackCodingRailSections;

/** The `SessionParts` token contributions use: real peer when present, fallback otherwise. */
export const SessionPartsToken: unknown = realSessionParts ?? FallbackSessionParts;

/** The declared-commands registry token (fallback path of `commandFn`). */
export const CommandsToken: unknown = realCommandsRegistry ?? FallbackCommands;

/** True when the real peer web modules loaded (contributions use real chord tokens). */
export const webPeerLoaded: boolean =
  realCodingRailSections !== undefined && realSessionParts !== undefined;

/** The peer's `command(self, cmd)` registrar, when loaded. */
export const realCommandFn: ((self: unknown, cmd: unknown) => void) | undefined =
  typeof webPeerModule?.["command"] === "function"
    ? (webPeerModule["command"] as (self: unknown, cmd: unknown) => void)
    : undefined;

/** The peer's `pageHold(self, component)` helper, when loaded. */
export const realPageHoldFn: ((self: unknown, component: unknown) => void) | undefined =
  typeof webPeerModule?.["pageHold"] === "function"
    ? (webPeerModule["pageHold"] as (self: unknown, component: unknown) => void)
    : undefined;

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
 * A command/section title for `key`: the real peer's `MessageData`
 * (via the plugin maker's `messages(catalog)`) when the peer is
 * present, else the Chinese string (the UI requirements name the
 * palette entries in Chinese; English ships in the same catalog).
 */
export function webMessageTitle(key: MessageKey): unknown {
  const maker = piRoamPeer?.plugin("lihui.workbench") as
    | { messages?: (catalogs: unknown) => { message: (k: string) => unknown } }
    | undefined;
  if (typeof maker?.messages === "function") {
    try {
      return maker.messages(messages).message(key);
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
 * Declare one command exactly as the peer's `command()` does.
 * With the peer loaded this is the real registrar (collects into the
 * real `Commands` registry); headlessly it contributes to the
 * fallback token under the same name+version.
 */
export function registerWebCommand(self: WebContributeSelf, cmd: unknown): void {
  if (realCommandFn) {
    realCommandFn(self, cmd);
    return;
  }
  self.contribute(CommandsToken, [cmd]);
}

/** Mount one page-life component exactly as the peer's `pageHold()` does. */
export function registerPageHold(self: WebContributeSelf, component: unknown): void {
  if (realPageHoldFn) {
    realPageHoldFn(self, component);
    return;
  }
  self.contribute(FallbackPageHold, [component]);
}
