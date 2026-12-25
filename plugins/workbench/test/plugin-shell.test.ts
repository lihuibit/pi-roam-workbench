import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { messages } from "../messages.ts";
import { workbenchPlugin } from "../plugin.ts";
import { WorkbenchBridgeContract } from "../contract.ts";
import serverFacet, { createServerFacet } from "../server.ts";
import workerFacet from "../worker.ts";
import { FakeFacetHost, FakeFacetSelf } from "./helpers.ts";

const pluginDir = fileURLToPath(new URL("../", import.meta.url));

describe("pi-roam 1.11.0 plugin shell", () => {
  it("plugin.json matches the manifest schema fields, with no entrypoint fields", () => {
    const manifest = JSON.parse(readFileSync(`${pluginDir}plugin.json`, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(manifest).sort(), [
      "$schema",
      "description",
      "icon",
      "name",
      "requires",
      "title",
      "version",
    ]);
    assert.equal(manifest.$schema, "https://pi.dev/schemas/pi-roam-plugin.schema.json");
    assert.equal(manifest.name, "lihui.workbench");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.title, "Workbench");
    assert.equal(manifest.icon, "smart_toy");
    assert.deepEqual(manifest.requires, ["pi.sessions"]);
    assert.equal(typeof manifest.description, "string");
    assert.ok((manifest.description as string).length > 0);
  });

  it("plugin.ts maker names every declaration under the plugin name", () => {
    assert.equal(workbenchPlugin.name, "lihui.workbench");
    assert.equal(workbenchPlugin.id("counter"), "lihui.workbench.counter");
  });

  it("server and worker facets are defineFacet setups; web.tsx is the real PR-6 facet", () => {
    assert.equal(typeof serverFacet.setup, "function");
    assert.equal(typeof workerFacet.setup, "function");
    // Server facet with an injected bridge serves the bridge CONTRACT via
    // host.serve (cross-process); the default factory (a real
    // WorkbenchServer) is not invoked here since it would open the
    // default data directory.
    const served = createServerFacet(() => ({}) as never);
    const serverHost = new FakeFacetHost();
    served.setup(serverHost, new FakeFacetSelf());
    assert.ok(serverHost.served.has(WorkbenchBridgeContract), "server facet must serve the bridge contract");
    // Worker facet against an empty registry world installs nothing.
    workerFacet.setup({ serve: () => {} }, new FakeFacetSelf());
    const web = readFileSync(`${pluginDir}web.tsx`, "utf8");
    assert.match(web, /export default defineFacet\(/);
    assert.match(web, /registerWorkbenchWeb/, "web facet registers through ui.ts (additive extensions only)");
    assert.ok(!web.includes("RailView"), "web facet must never mention, register, or replace the rail view token");
    assert.ok(!/from\s+["']react["']/.test(web), "web.tsx still avoids a static React import (peer-resolved in web-host.ts)");
    assert.equal(messages.en.title, "Workbench");
    assert.equal(messages.zh.newWorkspaceBot, "新建工作区 / 新建 Bot");
    assert.equal(messages.zh.editConventions, "编辑约定");
    assert.equal(messages.zh.rollover, "换新段");
  });

  it("declares zero external runtime dependencies", () => {
    const pkg = JSON.parse(readFileSync(`${pluginDir}package.json`, "utf8")) as Record<string, unknown>;
    assert.equal(pkg.dependencies, undefined);
    assert.deepEqual(pkg.peerDependencies, { "@earendil-works/pi-roam": ">=1.10.0 <2.0.0" });
    assert.deepEqual(pkg.peerDependenciesMeta, { "@earendil-works/pi-roam": { optional: true } });
    const dev = (pkg.devDependencies ?? {}) as Record<string, string>;
    assert.ok(!("react" in dev) && !("@earendil-works/pi-roam" in dev));
    assert.equal(pkg.type, "module");
  });

  it("package-lock.json is in sync with the peerDependencies (PR-3 QA follow-up)", () => {
    const pkg = JSON.parse(readFileSync(`${pluginDir}package.json`, "utf8")) as Record<string, unknown>;
    const lock = JSON.parse(readFileSync(`${pluginDir}../../package-lock.json`, "utf8")) as {
      packages: Record<string, Record<string, unknown>>;
    };
    const pluginEntry = lock.packages["plugins/workbench"];
    assert.ok(pluginEntry, "lockfile must carry the workbench workspace entry");
    assert.deepEqual(pluginEntry.peerDependencies, pkg.peerDependencies);
    assert.deepEqual(pluginEntry.peerDependenciesMeta, pkg.peerDependenciesMeta);
    assert.deepEqual(lock.packages[""]?.peerDependencies, pkg.peerDependencies);
    assert.equal(
      lock.packages["node_modules/@earendil-works/pi-roam"],
      undefined,
      "optional peer must not be installed as an external dependency",
    );
  });
});
