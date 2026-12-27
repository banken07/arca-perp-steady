// Arca Perp Steady sandbox entrypoint.
// The race is scored from the signed predicted.gg window snapshot that
// make.fun reads itself; this program only has to hand over the bind file.
// It copies PREDICTED.json from the repository mount (/bot) into the
// output directory (/output), creating that directory when needed.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';

const bindSource = '/bot/PREDICTED.json';
const outputDir = '/output';
const bindTarget = `${outputDir}/PREDICTED.json`;

if (!existsSync(bindSource)) {
  throw new Error(`bind file missing at ${bindSource}`);
}
mkdirSync(outputDir, { recursive: true });
copyFileSync(bindSource, bindTarget);
console.log(`Arca Perp Steady: bind receipt copied to ${bindTarget}`);
