// Ambient types for the optional `@earendil-works/pi-roam` peer specifiers
// (and `react`) this plugin statically imports. Static imports are what
// Pi Roam 1.11.0's `buildFacet` requires (host packages externalized,
// published API files inlined; a facet declares synchronously, so no
// top-level await/dynamic import). These declarations are deliberately
// permissive (`any`): plugin code treats every peer value structurally
// and validates shapes at runtime, and standalone type-checking must pass
// with no peer installed. They are never imported at runtime — when the
// peer is installed, the runtime modules are the real ones; only the
// types here are permissive. Test-time resolution to a stub when the
// peer is absent lives in `test-support/peer-stub/`.

declare module "@earendil-works/pi-roam/v1" {
  export const Translations: any;
  export const plugin: any;
  export const Server: any;
  export const BACKGROUND_CONTEXT: any;
  export const method: any;
  export const obj: any;
  export const opt: any;
  export const str: any;
  export const unknown: any;
  export const bool: any;
}

declare module "@earendil-works/pi-roam/v1/server" {
  export const ServerRuntime: any;
  export const Things: any;
  export const makeWorkspace: any;
  export const OneThing: any;
}

declare module "@earendil-works/pi-roam/v1/sessions" {
  export const SessionControl: any;
  export const SessionStart: any;
  export const SessionWorkspace: any;
  export const AgentKind: any;
  export const ROOT_MAIN: any;
}

declare module "@earendil-works/pi-roam/v1/environments" {
  export const ThisDevice: any;
}

declare module "@earendil-works/pi-roam/v1/server/environments" {
  export const placedLocation: any;
}

declare module "@earendil-works/pi-roam/v1/web" {
  export const useHeld: any;
  export const useCommand: any;
  export const useLinks: any;
  export const command: any;
  export const pageHold: any;
  export const Commands: any;
  export const appView: any;
  export const homePath: any;
  export const useRegistry: any;
}

declare module "@earendil-works/pi-roam/v1/web/coding" {
  export const CodingRailSections: any;
}

declare module "@earendil-works/pi-roam/v1/web/transcript" {
  export const SessionParts: any;
}

declare module "@earendil-works/pi-roam/v1/web/terminals" {
  export const TerminalsPane: any;
}

declare module "@earendil-works/pi-roam/v1/web/files" {
  export const FilesPane: any;
  export const FilePane: any;
}

declare module "@earendil-works/pi-roam/v1/web/sessions" {
  export const MainConversationOf: any;
}

declare module "@earendil-works/pi-roam/v1/testing" {
  export const pluginFacet: any;
  export const builtInPlugin: any;
}

declare module "react" {
  export const createElement: any;
  export const useState: any;
  export const useEffect: any;
  export const useRef: any;
  const React: any;
  export default React;
}

declare module "*.css" {
  const content: string;
  export default content;
}
