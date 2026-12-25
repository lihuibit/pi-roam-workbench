import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { piRoamPeer } from "../contract.ts";
import { locatePeer } from "./helpers.ts";

/**
 * Regression (Roam QA round-2, Must Fix 1): Pi Roam 1.11.0's REAL
 * `buildFacet` (via `pluginFacet` for server/worker and chord's
 * `buildFacet` directly for web) must build all three facets of this
 * plugin cleanly. `pi-roam plugin check` does not catch top-level
 * await — only a real build does — so this suite builds for real:
 * server and worker through the public testing API, web through
 * chord's builder with the page's host packages (the same options
 * the page stand-in uses), then evaluates the web script and runs
 * its setup against a recording self.
 *
 * Peer-only: skipped standalone (no `@earendil-works/pi-roam`).
 */

const testDir = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(testDir, "..");
const repoRoot = join(testDir, "..", "..", "..");

// Pi Roam 1.11.0 `KINDS.web.hostPackages` (app.ts), pinned with the peer.
const WEB_HOST_PACKAGES = [
  "@earendil-works/pi-roam/v1",
  "@earendil-works/pi-roam/v1/web",
  "@earendil-works/pi-roam/v1/web/kit",
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@earendil-works/elanor-react",
  "marked",
  "@earendil-works/elanor-markdown/core",
  "@earendil-works/elanor-markdown/react",
  "@base-ui/react/accordion",
  "@base-ui/react/autocomplete",
  "@base-ui/react/button",
  "@base-ui/react/collapsible",
  "@base-ui/react/context-menu",
  "@base-ui/react/popover",
  "@base-ui/react/tooltip",
] as const;

// Pi Roam 1.11.0 `PLUGIN_API_FILES.modules`.
const API_MODULES = ["server", "worker", "web", "web/kit", "testing", "testing/page", "testing/register"] as const;

const located = locatePeer();
const peerReady = piRoamPeer !== null && located !== null && located.chordPluginsUrl !== null;

describe("real buildFacet builds all three facets (peer installed)", () => {
  it(
    "server and worker facets build + evaluate via pluginFacet with the repository root",
    { skip: !peerReady, timeout: 180_000 },
    async () => {
      const testing = (await import("@earendil-works/pi-roam/v1/testing")) as {
        pluginFacet(
          dir: string,
          kind: "server" | "worker",
          context: unknown,
          options?: { root?: string },
        ): Promise<{ name: string; facet: { setup?: unknown } }>;
      };
      const background = (piRoamPeer as { BACKGROUND_CONTEXT: object }).BACKGROUND_CONTEXT;
      for (const kind of ["server", "worker"] as const) {
        // Rejects naming every build error (incl. any top-level await).
        const built = await testing.pluginFacet(pluginDir, kind, background, { root: repoRoot });
        assert.equal(typeof built.facet?.setup, "function", `${kind} facet must declare synchronously`);
      }
    },
  );

  it(
    "web facet builds via chord buildFacet, evaluates, and setup contributes only additive registries",
    { skip: !peerReady, timeout: 180_000 },
    async () => {
      const chordPlugins = (await import(located!.chordPluginsUrl!)) as {
        buildFacet(
          plugin: unknown,
          kind: string,
          options: Record<string, unknown>,
          context: unknown,
        ): Promise<{ kind: string; errors?: string[] }>;
        discoverPlugins(
          roots: string[],
          options: { kinds: string[] },
          context: unknown,
        ): Promise<{ plugins: Array<Record<string, unknown>>; problems: unknown[] }>;
        evaluateFacet(
          built: unknown,
          options: { hostPackages: Record<string, unknown>; plugin: unknown },
        ): { setup: (host: unknown, self: unknown) => void };
        HostExports: new (hosts: { dir: string; conditions: string[] }) => unknown;
      };
      const background = (piRoamPeer as { BACKGROUND_CONTEXT: object }).BACKGROUND_CONTEXT;
      const discovery = await chordPlugins.discoverPlugins(
        [repoRoot],
        { kinds: ["server", "worker", "web"] },
        background,
      );
      assert.deepEqual(discovery.problems, []);
      const { realpathSync } = await import("node:fs");
      const plugin = discovery.plugins.find((candidate) => candidate.dir === realpathSync(pluginDir));
      assert.ok(plugin, "plugin must be discovered from the repository root");
      assert.ok(plugin.facets, "discovered plugin carries facets");
      const facets = plugin.facets as Record<string, string>;
      assert.match(facets.web ?? "", /web\.tsx$/);

      const built = await chordPlugins.buildFacet(
        plugin,
        "web",
        {
          hostPackages: [...WEB_HOST_PACKAGES],
          platform: "browser",
          plugins: discovery.plugins,
          api: {
            name: "@earendil-works/pi-roam",
            versions: ["v1"],
            files: { dir: located!.piRoot, modules: [...API_MODULES], conditions: ["source"] },
          },
          hostExports: new chordPlugins.HostExports({ dir: located!.piRoot, conditions: [] }),
        },
        background,
      );
      assert.equal(
        built.kind,
        "script",
        `web facet must build cleanly (errors: ${(built.errors ?? []).join("; ")})`,
      );

      // Evaluate with the page host packages this facet actually requires.
      const modules: Record<string, unknown> = {};
      for (const specifier of ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/web", "react"]) {
        modules[specifier] = await import(specifier);
      }
      const facet = chordPlugins.evaluateFacet(built, { hostPackages: modules, plugin });
      assert.equal(typeof facet.setup, "function");

      const contributed: Array<{ name: unknown; kind: unknown }> = [];
      facet.setup(
        { serve: () => undefined },
        {
          contribute: (token: unknown) => {
            const record = token as { name?: unknown; kind?: unknown };
            contributed.push({ name: record.name, kind: record.kind });
          },
        },
      );
      const names = contributed.map((entry) => String(entry.name));
      assert.ok(names.includes("pi.coding.rail-sections"), `body group contributed: ${names.join(", ")}`);
      assert.ok(names.includes("pi.transcript.session-parts"), `header item contributed: ${names.join(", ")}`);
      assert.ok(names.includes("pi.command-declarations"), `commands contributed: ${names.join(", ")}`);
      assert.ok(
        !names.some((name) => name.includes("rail-view")),
        "web facet must never contribute to/replace the rail view token",
      );
    },
  );
});
