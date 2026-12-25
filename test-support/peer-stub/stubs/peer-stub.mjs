// Standalone-test stand-in for the optional `@earendil-works/pi-roam` peer
// (and `react`), resolved ONLY when the real packages are not installed
// (see ../hooks.mjs). Plugin code statically imports the real specifiers —
// the shape Pi Roam's `buildFacet` requires — and detects this stub by the
// `__peerStub` marker, falling back to its structural shapes exactly as it
// did when the peer was absent. Every export the plugin imports is present
// so ESM linking succeeds; calling any of them is a bug and throws.
const fail = (name) => () => {
  throw new Error(`peer stub: ${name} called while @earendil-works/pi-roam is not installed (standalone test mode)`);
};

export const __peerStub = true;

// @earendil-works/pi-roam/v1 (contract declarations)
export const Translations = Object.freeze({ kind: "registry", name: "chord.translations", version: 1 });
export const plugin = fail("plugin");
export const Server = fail("Server");
export const BACKGROUND_CONTEXT = undefined;
export const method = fail("method");
export const obj = fail("obj");
export const opt = fail("opt");
export const str = fail("str");
export const unknown = fail("unknown");
export const bool = fail("bool");

// @earendil-works/pi-roam/v1/server (piroam-host)
export const ServerRuntime = Object.freeze({ kind: "registry", name: "pi.server-runtime", version: 1 });
export const Things = Object.freeze({ kind: "stub", name: "pi.things" });
export const makeWorkspace = fail("makeWorkspace");
export const OneThing = Object.freeze({ kind: "stub", name: "pi.things.one" });

// @earendil-works/pi-roam/v1/sessions
export const SessionControl = Object.freeze({ kind: "stub", name: "pi.sessions.control" });
export const SessionWorkspace = Object.freeze({ kind: "stub", name: "pi.sessions.session" });
export const AgentKind = Object.freeze({ kind: "stub", name: "pi.sessions.agent" });
export const ROOT_MAIN = "stub-root-main";

// @earendil-works/pi-roam/v1/environments
export const ThisDevice = Object.freeze({ kind: "stub", name: "pi.environments.this-device" });

// @earendil-works/pi-roam/v1/server/environments
export const placedLocation = fail("placedLocation");

// @earendil-works/pi-roam/v1/web
export const useHeld = fail("useHeld");
export const useCommand = fail("useCommand");
export const useLinks = fail("useLinks");
export const appView = fail("appView");
export const homePath = fail("homePath");
export const useRegistry = fail("useRegistry");
export const command = fail("command");
export const pageHold = fail("pageHold");
export const Commands = Object.freeze({ kind: "registry", name: "pi.command-declarations", version: 1 });

// @earendil-works/pi-roam/v1/web/coding
export const CodingRailSections = Object.freeze({ kind: "registry", name: "pi.coding.rail-sections", version: 1 });
export const SessionFrame = Object.freeze({ part: "pi.coding.session-frame" });

// @earendil-works/pi-roam/v1/web/transcript
export const SessionParts = Object.freeze({ kind: "registry", name: "pi.transcript.session-parts", version: 1 });
export const TerminalsPane = Object.freeze({ part: "pi.terminals.pane" });
export const FilesPane = Object.freeze({ part: "pi.files.pane" });
export const FilePane = Object.freeze({ part: "pi.files.file" });
export const MainConversationOf = fail("MainConversationOf");

// react
export const createElement = fail("createElement");
export const useState = fail("useState");
export const useEffect = fail("useEffect");
