// Sandbox entrypoint for the make.fun "predicted-stocks-week-01" entry (program/v1, Node 22).
// The grader runs this offline (no network, no secrets) with the repository mounted at /bot
// and only checks that the signed bind receipt lands at /output/PREDICTED.json.
// Live trading runs from bot/trader.py on the entrant's own machine (see README.md).

import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const src = join(botDir, 'PREDICTED.json');
const dst = join(outDir, 'PREDICTED.json');

if (!existsSync(src)) {
  console.error(`PREDICTED.json not found at ${src}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
copyFileSync(src, dst);
console.log(`copied ${src} -> ${dst}`);
