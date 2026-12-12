#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const sourcePath = resolve(pkgRoot, '../../src/data/residential-asn-catalog.json');
const targetPath = resolve(pkgRoot, 'data/residential-asn-catalog.json');

if (!existsSync(sourcePath)) {
  if (existsSync(targetPath)) {
    console.log(`[sync:data] Standalone mode — keeping bundled ${targetPath}`);
    process.exit(0);
  }
  console.error(`[sync:data] Missing source catalog: ${sourcePath}`);
  process.exit(1);
}

mkdirSync(dirname(targetPath), { recursive: true });
copyFileSync(sourcePath, targetPath);
console.log(`[sync:data] Synced residential ASN catalog -> ${targetPath}`);
