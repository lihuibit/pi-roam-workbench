// Host-facing structural types, kept local so this plugin type-checks
// and tests standalone (no Pi Roam or React package required). The shapes
// mirror Pi Roam 1.11.0: `defineFacet(setup)` answers `{ setup }`, and a
// Bot's session is a `SessionWorkspace` made through the host's
// `makeWorkspace` — encapsulated here behind `SessionHost` so the server
// can be driven by an injected fake in unit tests.

/** What a facet's setup may serve on its host (Pi Roam `FacetHost`, structural subset). */
export interface FacetHost {
  serve(type: unknown, factory: (...args: never[]) => unknown): void;
}

/** What a facet's setup may contribute to registries (Pi Roam `FacetSelf`, structural subset). */
export interface FacetSelf {
  contribute(registry: unknown, value: unknown): void;
}

/** A facet: the setup Pi Roam runs once per host (server per Pi, worker per session, web per tab). */
export interface Facet {
  readonly setup: (host: FacetHost, self: FacetSelf) => void;
}

/** Defines a facet from its setup, by filename convention (`server.ts`/`worker.ts`/`web.tsx`). */
export function defineFacet(setup: Facet["setup"]): Facet {
  return { setup };
}

/** Input for making one Bot session workspace on the host. */
export interface MakeWorkspaceInput {
  name: string;
  /** The Bot's main model, or null for the session defaults. */
  model: string | null;
  /** The bound workspace's directory. */
  location: string;
  /** A Bot session is never shared with rows from above. */
  shared: false;
}

/** The host adapter over Pi Roam's `makeWorkspace(SessionWorkspace, …)`. */
export interface SessionHost {
  makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }>;
}
