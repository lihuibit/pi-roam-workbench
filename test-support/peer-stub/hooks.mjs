// Resolution hooks for standalone `node --test` runs (registered by
// register.mjs, loaded via `--import` from the root test script): the
// plugin's facets statically import the optional peer specifiers, which
// Pi Roam's buildFacet externalizes/inlines in production. When the real
// packages are installed (peer verification), resolution passes through
// untouched; when they are absent, imports land on ./stubs/peer-stub.mjs,
// whose `__peerStub` marker makes plugin code take its fallback paths.
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STUB_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "stubs", "peer-stub.mjs")).href;

const PEER_SPECIFIERS = new Set([
  "@earendil-works/pi-roam/v1",
  "@earendil-works/pi-roam/v1/server",
  "@earendil-works/pi-roam/v1/sessions",
  "@earendil-works/pi-roam/v1/environments",
  "@earendil-works/pi-roam/v1/server/environments",
  "@earendil-works/pi-roam/v1/web",
  "@earendil-works/pi-roam/v1/web/coding",
  "@earendil-works/pi-roam/v1/web/transcript",
  "@earendil-works/pi-roam/v1/web/terminals",
  "@earendil-works/pi-roam/v1/web/files",
  "@earendil-works/pi-roam/v1/web/sessions",
  "react",
]);

export async function resolve(specifier, context, nextResolve) {
  // Production web facets import their CSS bundle statically
  // (`import "./workbench-app.css"`); plain Node has no CSS loader, so
  // test-time imports of a web facet resolve stylesheets to an empty
  // module (the real buildFacet/esbuild bundles them for the browser).
  if (specifier.endsWith(".css")) {
    return { url: "data:text/javascript,export%20default%20%27%27", shortCircuit: true };
  }
  if (!PEER_SPECIFIERS.has(specifier)) return nextResolve(specifier, context);
  try {
    return await nextResolve(specifier, context);
  } catch {
    return { url: STUB_URL, shortCircuit: true };
  }
}
