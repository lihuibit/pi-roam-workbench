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
        ): Promise<{
          kind: string;
          errors?: string[];
          css?: { name?: unknown; text?: unknown } | null;
          source?: unknown;
        }>;
        discoverPlugins(
          roots: string[],
          options: { kinds: string[] },
          context: unknown,
        ): Promise<{ plugins: Array<Record<string, unknown>>; problems: unknown[] }>;
        evaluateFacet(
          built: unknown,
          options: { hostPackages: Record<string, unknown>; plugin: unknown },
        ): { setup: (host: unknown, self: unknown) => void };
        // Present in chord 1.11+, absent in 1.10 (hostExports is optional there).
        HostExports?: new (hosts: { dir: string; conditions: string[] }) => unknown;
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

      // Pi Roam 1.10.0's API surface is a subset of 1.11.0's (no
      // `web/kit`, `testing/page`, or `testing/register` modules, and
      // chord 1.10 exports no `HostExports`): offer only the API
      // files the installed peer actually ships, and pass
      // `hostExports` only when the chord build provides it. The
      // plugin's own imports (`v1`, `v1/web`, `v1/web/coding`,
      // `v1/web/transcript`, `react`) exist on both.
      const { existsSync } = await import("node:fs");
      const apiModules = API_MODULES.filter((mod) =>
        existsSync(join(located!.piRoot, "src", "api", "v1", `${mod}.ts`)),
      );
      assert.ok(apiModules.includes("web"), "peer ships the web API module");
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
            files: { dir: located!.piRoot, modules: apiModules, conditions: ["source"] },
          },
          ...(typeof chordPlugins.HostExports === "function"
            ? { hostExports: new chordPlugins.HostExports({ dir: located!.piRoot, conditions: [] }) }
            : {}),
        },
        background,
      );
      assert.equal(
        built.kind,
        "script",
        `web facet must build cleanly (errors: ${(built.errors ?? []).join("; ")})`,
      );
      // QA round (PR #10 follow-up): the app stylesheet is a real
      // statically-imported CSS file bundled by buildFacet as a
      // same-origin `.css` asset (CSP `style-src 'self'` forbids the
      // inline `<style>` element it replaced): the build must emit it
      // with the design tokens, and the built script must not carry an
      // inline style tag.
      assert.ok(built.css && typeof built.css.name === "string", "web build emits a css asset");
      assert.match(String(built.css.name), /\.css$/, "css asset name");
      const cssText = String(built.css.text ?? "");
      assert.ok(cssText.includes("--wb-bg:"), "css asset carries the light design tokens");
      assert.ok(/\[data-theme="?dark"?\]/.test(cssText), "css asset carries the dark theme rules (minified or not)");
      assert.ok(cssText.includes(".wb-langseg"), "css asset carries the locale segment styles");
      assert.ok(
        cssText.includes("--semantic-color-text-primary") && cssText.includes("color-scheme:dark"),
        "css asset carries the Elanor semantic dark scope for embedded native views",
      );
      assert.ok(
        !String(built.source ?? "").includes("<style"),
        "built web script contains no inline <style> (CSP-safe)",
      );

      // Evaluate with the page host packages this facet actually requires.
      const modules: Record<string, unknown> = {};
      for (const specifier of ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/web", "react"]) {
        modules[specifier] = await import(specifier);
      }
      const facet = chordPlugins.evaluateFacet(built, { hostPackages: modules, plugin });
      assert.equal(typeof facet.setup, "function");

      const contributed: Array<{ name: unknown; kind: unknown; value: unknown }> = [];
      facet.setup(
        { serve: () => undefined },
        {
          contribute: (token: unknown, value: unknown) => {
            const record = token as { name?: unknown; kind?: unknown };
            contributed.push({ name: record.name, kind: record.kind, value });
          },
        },
      );
      const names = contributed.map((entry) => String(entry.name));
      assert.ok(names.includes("pi.coding.rail-sections"), `body group contributed: ${names.join(", ")}`);
      assert.ok(names.includes("pi.transcript.session-parts"), `header item contributed: ${names.join(", ")}`);
      // PR #9b (Coding App never renders slot "header" there): the
      // SAME SessionParts contribution must carry the memory side
      // entry (real `sidePart` shape, with `commands` mounting
      // Ctrl+K rollover via `SessionCommands`), and the composer
      // badge must land on `ComposerParts`.
      const sessionParts = contributed.find((entry) => entry.name === "pi.transcript.session-parts")
        ?.value as Array<Record<string, unknown>>;
      assert.ok(
        sessionParts.some((part) => part["slot"] === "header"),
        "header slot kept for placed contexts",
      );
      const sideEntry = sessionParts.find((part) => part["slot"] === "side");
      assert.ok(sideEntry, "side slot registered (the Coding App renders this one)");
      assert.equal(sideEntry["part"], "lihui.workbench.memory");
      assert.equal(sideEntry["placement"], "beside");
      assert.equal(sideEntry["opens"], "menu");
      assert.equal(typeof sideEntry["commands"], "function", "side commands mount SessionCommands handlers");
      assert.ok(names.includes("pi.transcript.composer-parts"), `composer badge contributed: ${names.join(", ")}`);
      const composerParts = contributed.find((entry) => entry.name === "pi.transcript.composer-parts")
        ?.value as Array<Record<string, unknown>>;
      const badgeEntry = composerParts.find((part) => part["slot"] === "below");
      assert.ok(badgeEntry, "composer badge registered in the below slot");
      assert.equal(badgeEntry["part"], "lihui.workbench.composer-badge");
      assert.ok(names.includes("pi.command-declarations"), `commands contributed: ${names.join(", ")}`);
      assert.ok(
        !names.some((name) => name.includes("rail-view")),
        "web facet must never contribute to/replace the rail view token",
      );

      // Translations: the facet's own catalogs are contributed to the
      // real `chord.translations` registry, so MessageData titles
      // (rail section + palette commands) render in-language instead
      // of as raw keys (`workbenchSection`, `newWorkspaceBot`).
      assert.ok(names.includes("chord.translations"), `translations contributed: ${names.join(", ")}`);
      const translations = contributed.find((entry) => entry.name === "chord.translations");
      const payload = translations?.value as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(payload) && payload.length >= 2, "catalog payload is a locale list");
      for (const entry of payload) assert.equal(entry["namespace"], "lihui.workbench");
      const byLocale = new Map(payload.map((entry) => [entry["locale"] as string, entry]));
      const enMessages = byLocale.get("en")?.["messages"] as Record<string, string>;
      const zhMessages = byLocale.get("zh")?.["messages"] as Record<string, string>;
      assert.equal(enMessages["workbenchSection"], "Workbench");
      assert.equal(zhMessages["workbenchSection"], "工作台");
      assert.equal(zhMessages["newWorkspaceBot"], "新建工作区 / 新建 Bot");
      assert.equal(zhMessages["editConventions"], "编辑约定");
      assert.equal(zhMessages["rollover"], "换新段");
      assert.ok(byLocale.get("en")?.["declaration"], "first entry carries the catalog declaration");

      // The titles actually contributed are MessageData for this
      // namespace (rendered from the catalog above), not raw strings.
      const railEntries = contributed.find((entry) => entry.name === "pi.coding.rail-sections")
        ?.value as Array<Record<string, unknown>>;
      const railTitle = railEntries[0]?.["title"] as { namespace?: unknown; key?: unknown };
      assert.equal(railTitle.namespace, "lihui.workbench");
      assert.equal(railTitle.key, "workbenchSection");
      const commandEntries = contributed
        .filter((entry) => entry.name === "pi.command-declarations")
        .flatMap((entry) => entry.value as Array<Record<string, unknown>>);
      assert.deepEqual(
        commandEntries.map((cmd) => (cmd["title"] as { key?: unknown })?.key),
        ["newWorkspaceBot", "editConventions", "rollover"],
      );
      for (const cmd of commandEntries) {
        assert.equal((cmd["title"] as { namespace?: unknown }).namespace, "lihui.workbench");
      }
    },
  );
});
