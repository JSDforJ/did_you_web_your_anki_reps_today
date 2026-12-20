import { access, cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(root, 'src');
const manifestsDir = path.join(root, 'manifests');
const distDir = path.join(root, 'dist');

const targets = [
  { name: 'chrome', manifest: 'chrome.json' },
  { name: 'firefox', manifest: 'firefox.json' },
];

function collectManifestFiles(manifest) {
  const files = new Set();

  for (const file of Object.values(manifest.icons || {})) files.add(file);
  for (const file of Object.values(manifest.action?.default_icon || {})) files.add(file);
  if (manifest.action?.default_popup) files.add(manifest.action.default_popup);
  if (manifest.options_ui?.page) files.add(manifest.options_ui.page);
  if (manifest.background?.service_worker) files.add(manifest.background.service_worker);
  for (const file of manifest.background?.scripts || []) files.add(file);

  for (const script of manifest.content_scripts || []) {
    for (const file of script.js || []) files.add(file);
    for (const file of script.css || []) files.add(file);
  }

  return [...files];
}

for (const target of targets) {
  const outDir = path.join(distDir, target.name);
  const manifestPath = path.join(manifestsDir, target.manifest);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(srcDir, outDir, { recursive: true });
  await cp(manifestPath, path.join(outDir, 'manifest.json'));

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const file of collectManifestFiles(manifest)) {
    try {
      await access(path.join(outDir, file));
    } catch {
      throw new Error(`${target.name} manifest references missing file: ${file}`);
    }
  }

  console.log(`Built ${target.name}: ${path.relative(root, outDir)}`);
}
