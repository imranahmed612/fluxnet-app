import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(sourceDirectory, "..");
const defaultOutputDirectory = path.join(repositoryRoot, "artifacts", "chrome-extension");

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function manifestFiles(manifest) {
  return [
    ...Object.values(manifest.icons || {}),
    ...(manifest.content_scripts || []).flatMap(({ js = [], css = [] }) => [...js, ...css]),
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...Object.values(manifest.action?.default_icon || {}),
    manifest.options_page,
    manifest.options_ui?.page,
  ].filter(Boolean);
}

export async function buildExtension(outputDirectory = defaultOutputDirectory) {
  const output = path.resolve(outputDirectory);
  const isDefaultOutput = output === defaultOutputDirectory;
  const isTemporaryOutput = isWithin(path.resolve(os.tmpdir()), output);
  if ((!isDefaultOutput && !isTemporaryOutput)
    || output === repositoryRoot
    || isWithin(output, sourceDirectory)
    || output === sourceDirectory) {
    throw new Error("The extension build output must be the configured artifact folder or a temporary test folder.");
  }

  // Preserve the output directory inode/handle on Windows so Chrome's unpacked
  // extension directory watcher stays valid across rebuilds; clean child entries only.
  await mkdir(output, { recursive: true });
  const existingEntries = await readdir(output);
  await Promise.all(existingEntries.map((entry) => rm(path.join(output, entry), { recursive: true, force: true })));

  await cp(sourceDirectory, output, {
    recursive: true,
    filter(source) {
      const relative = path.relative(sourceDirectory, source);
      if (!relative) return true;
      const [first, ...rest] = relative.split(path.sep);
      return first !== "tests" && !(first === "build.mjs" && rest.length === 0);
    },
  });

  const contentScriptPath = path.join(output, "content.js");
  const contentScript = await readFile(contentScriptPath, "utf8");
  const productionContentScript = contentScript.replace(
    /\s*\/\* DEV_DIAGNOSTICS_START \*\/[\s\S]*?\/\* DEV_DIAGNOSTICS_END \*\//g,
    "",
  );
  await writeFile(contentScriptPath, productionContentScript);

  const bridgePath = path.join(output, "instagram-mse-bridge.js");
  const backgroundPath = path.join(output, "background.js");
  const [bridgeOut, backgroundOut] = await Promise.all([
    readFile(bridgePath, "utf8"),
    readFile(backgroundPath, "utf8"),
  ]);
  const bridgeBuild = /BRIDGE_BUILD_ID\s*=\s*"([^"]+)"/.exec(bridgeOut)?.[1] || "";
  const contentBuild = /FLUXNET_CONTENT_BUILD_ID\s*=\s*"([^"]+)"/.exec(productionContentScript)?.[1] || "";
  const bgBuild = /FLUXNET_BG_BUILD_ID\s*=\s*"([^"]+)"/.exec(backgroundOut)?.[1] || "";
  if (!bridgeBuild || bridgeBuild !== contentBuild || bridgeBuild !== bgBuild) {
    throw new Error(
      `Extension build ID mismatch: bridge="${bridgeBuild}", content="${contentBuild}", background="${bgBuild}".`,
    );
  }

  const manifestPath = path.join(output, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const now = new Date();
  await utimes(manifestPath, now, now);

  // Part 34: compute deterministic build hash over the built extension files
  const hasher = createHash("sha256");
  hasher.update(await readFile(manifestPath));
  const filesToHash = manifestFiles(manifest).sort();
  for (const file of filesToHash) {
    const filePath = path.join(output, file);
    const bytes = await readFile(filePath);
    hasher.update(file);
    hasher.update(bytes);
    await utimes(filePath, now, now);
  }
  const buildHash = hasher.digest("hex").slice(0, 16);
  const isRelease = process.env.NODE_ENV === "production" || process.argv.includes("--release");
  const devMeta = isRelease
    ? { dev: false, hash: buildHash, pollUrl: null }
    : { dev: true, hash: buildHash, pollUrl: "http://localhost:1420/extension-dev-reload.json" };
  await writeFile(path.join(output, "dev-build-meta.json"), `${JSON.stringify(devMeta, null, 2)}\n`);

  // Write the dev-server manifest JSON so background.js can auto-reload in dev mode without manual reloads
  if (isDefaultOutput && !isRelease) {
    const publicDir = path.join(repositoryRoot, "public");
    await mkdir(publicDir, { recursive: true });
    await writeFile(
      path.join(publicDir, "extension-dev-reload.json"),
      `${JSON.stringify({ hash: buildHash, builtAt: now.getTime() }, null, 2)}\n`,
    );
  }
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2] ? path.resolve(process.argv[2]) : defaultOutputDirectory;
  await buildExtension(output);
  console.log(`Built unpacked extension at ${output}`);
}
