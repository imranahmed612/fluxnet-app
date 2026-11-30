import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildExtension } from "../build.mjs";

test("reproducible extension package includes every manifest resource and gesture script", async () => {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "fluxnet-extension-build-"));
  const outputDirectory = path.join(tempDirectory, "unpacked");
  try {
    await buildExtension(outputDirectory);
    const manifest = JSON.parse(await readFile(path.join(outputDirectory, "manifest.json"), "utf8"));
    const manifestFiles = [
      ...Object.values(manifest.icons || {}),
      ...(manifest.content_scripts || []).flatMap(({ js = [], css = [] }) => [...js, ...css]),
      manifest.background?.service_worker,
      manifest.action?.default_popup,
      ...Object.values(manifest.action?.default_icon || {}),
      manifest.options_page,
      manifest.options_ui?.page,
    ].filter(Boolean);

    assert.ok(manifest.content_scripts.some(({ js }) => js.includes("download-gesture.js")));
    const builtContent = await readFile(path.join(outputDirectory, "content.js"), "utf8");
    const builtBridge = await readFile(path.join(outputDirectory, "instagram-mse-bridge.js"), "utf8");
    const builtBackground = await readFile(path.join(outputDirectory, "background.js"), "utf8");
    assert.doesNotMatch(builtContent, /DEV_DIAGNOSTICS|FluxNet overlay diagnostic|__FLUXNET_OVERLAY_DIAGNOSTICS__/);
    const bridgeBuildId = /BRIDGE_BUILD_ID\s*=\s*"([^"]+)"/.exec(builtBridge)?.[1];
    const contentBuildId = /FLUXNET_CONTENT_BUILD_ID\s*=\s*"([^"]+)"/.exec(builtContent)?.[1];
    const bgBuildId = /FLUXNET_BG_BUILD_ID\s*=\s*"([^"]+)"/.exec(builtBackground)?.[1];
    assert.ok(bridgeBuildId, "instagram-mse-bridge.js must declare BRIDGE_BUILD_ID");
    assert.equal(contentBuildId, bridgeBuildId, "content.js build ID must match instagram-mse-bridge.js");
    assert.equal(bgBuildId, bridgeBuildId, "background.js build ID must match instagram-mse-bridge.js");
    for (const file of manifestFiles) {
      await readFile(path.join(outputDirectory, file));
    }
    assert.equal(
      await readFile(path.join(outputDirectory, "download-gesture.js"), "utf8"),
      await readFile(new URL("../download-gesture.js", import.meta.url), "utf8"),
    );
    await assert.rejects(readFile(path.join(outputDirectory, "tests", "media.test.mjs")));
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
