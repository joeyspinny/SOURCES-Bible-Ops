import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcPath = path.join(rootDir, 'public', 'dashboard.html');
const outPath = path.join(rootDir, 'cloudflare', 'dashboardHtml.mjs');

const html = fs.readFileSync(srcPath, 'utf8');
const content = `// Auto-generated from public/dashboard.html via scripts/sync-dashboard-html.mjs\nexport const DASHBOARD_HTML = ${JSON.stringify(html)};\n`;
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, content, 'utf8');
console.log(`Synced ${srcPath} -> ${outPath} (${html.length} bytes)`);
