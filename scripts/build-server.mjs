import { build } from 'esbuild';
import fs from 'node:fs';

fs.rmSync('dist/server', { recursive: true, force: true });
await build({
  entryPoints: ['server/src/index.ts'], outfile: 'dist/server/index.js', bundle: true, platform: 'node', target: 'node22', format: 'esm',
  packages: 'external',   // runtime deps come from node_modules (installed with --omit=dev in the image)
  sourcemap: true, logLevel: 'info',
});
fs.cpSync('server/migrations', 'dist/migrations', { recursive: true });
console.log('server built → dist/server/index.js');
