import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const ENTRY_TS = path.join(PLUGIN_ROOT, 'ui', 'src', 'app.ts');
const TEMPLATE_HTML = path.join(PLUGIN_ROOT, 'ui', 'src', 'template.html');
const OUT_HTML = path.join(PLUGIN_ROOT, 'ui', 'dist', 'panel.html');
const PLACEHOLDER = '/*__APP_BUNDLE__*/';
const MAX_BYTES = 10 * 1024 * 1024;

async function main() {
  if (!fs.existsSync(ENTRY_TS)) {
    throw new Error(`Missing UI entry file: ${ENTRY_TS}`);
  }
  if (!fs.existsSync(TEMPLATE_HTML)) {
    throw new Error(`Missing UI template file: ${TEMPLATE_HTML}`);
  }

  const template = fs.readFileSync(TEMPLATE_HTML, 'utf8');
  if (!template.includes(PLACEHOLDER)) {
    throw new Error(`Template HTML missing placeholder "${PLACEHOLDER}"`);
  }

  const result = await esbuild.build({
    entryPoints: [ENTRY_TS],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022'],
    write: false,
    logLevel: 'silent',
  });

  const bundledJs = result.outputFiles?.[0]?.text;
  if (!bundledJs || !bundledJs.trim()) {
    throw new Error('esbuild produced an empty JS bundle.');
  }

  // Use replacer function so `$` sequences inside minified JS are never interpreted by String.replace.
  const finalHtml = template.replace(PLACEHOLDER, () => bundledJs);
  const byteLen = Buffer.byteLength(finalHtml, 'utf8');
  if (byteLen > MAX_BYTES) {
    throw new Error(`Built panel.html exceeds 10 MiB limit (${byteLen} bytes).`);
  }

  fs.mkdirSync(path.dirname(OUT_HTML), { recursive: true });
  fs.writeFileSync(OUT_HTML, finalHtml, 'utf8');
  console.log(`Built ${path.relative(PLUGIN_ROOT, OUT_HTML)} (${(byteLen / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
