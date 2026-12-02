/**
 * Verrou du bundle public initial.
 *
 * Usage : `npx vite build --sourcemap && node scripts/audit-public-bundle.mjs`.
 * Les sourcemaps servent UNIQUEMENT a auditer les modules du chunk d entree ;
 * le build deploye est ensuite regenere sans `--sourcemap`.
 *
 * INVARIANT : un visiteur anonyme ne doit telecharger ni le temps reel
 * (Socket.IO), ni Zod classique et ses convertisseurs JSON Schema.
 * PIEGE : les liens modulepreload du HTML comptent dans le chemin initial,
 * meme si le module ne s execute qu apres le rendu.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const DIST = 'dist';
const html = readFileSync(join(DIST, 'index.html'), 'utf8');
const initialFiles = [...new Set(
  [...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((match) => match[1]),
)];
const entryFile = /<script type="module" crossorigin src="\/assets\/([^"]+\.js)"/.exec(html)?.[1];

if (!entryFile) {
  throw new Error('Chunk d entree introuvable dans dist/index.html');
}

let entrySources;
try {
  const map = JSON.parse(readFileSync(join(DIST, 'assets', `${entryFile}.map`), 'utf8'));
  entrySources = map.sources || [];
} catch {
  throw new Error('Sourcemap absente : lance `npx vite build --sourcemap` avant cet audit.');
}

// PIEGE : verrouiller seulement la sourcemap de l'entree laissait passer un
// module interdit dans un chunk PRELOADÉ nomme autrement. On fusionne les
// modules de tout le chemin initial (entree + modulepreload).
//
// PIEGE 2 : `rolldown-runtime-*.js` est le runtime de chunking genere sans
// sourcemap. Il ne contient aucun module applicatif (juste le chargement des
// chunks), il est donc sur liste blanche explicite. Tout AUTRE fichier sans
// sourcemap fait echouer l'audit : on ne pourrait pas prouver son contenu.
const RUNTIME_SANS_SOURCEMAP = /^rolldown-runtime-.*\.js$/;

let initialSources = [...entrySources];
const sansSourcemap = [];
for (const file of initialFiles) {
  if (file === entryFile) continue;
  try {
    const map = JSON.parse(readFileSync(join(DIST, 'assets', `${file}.map`), 'utf8'));
    initialSources = [...initialSources, ...(map.sources || [])];
  } catch {
    if (!RUNTIME_SANS_SOURCEMAP.test(file)) sansSourcemap.push(file);
  }
}
if (sansSourcemap.length > 0) {
  throw new Error(`Sourcemap absente pour : ${sansSourcemap.join(', ')} (lance le build avec --sourcemap).`);
}

const failures = [];
const realtimePreloads = initialFiles.filter((file) => file.includes('socketConnectionStore'));
if (realtimePreloads.length > 0) {
  failures.push(`temps reel precharge : ${realtimePreloads.join(', ')}`);
}

const realtimeModules = initialSources.filter((source) => source.includes('node_modules/socket.io-client/'));
if (realtimeModules.length > 0) {
  failures.push(`Socket.IO dans le chemin initial : ${realtimeModules.length} modules`);
}

const classicZod = initialSources.filter((source) => source.includes('node_modules/zod/v4/classic/'));
if (classicZod.length > 0) {
  failures.push(`Zod classique dans le chemin initial : ${classicZod.length} modules`);
}

const jsonSchemaModules = initialSources.filter((source) => (
  source.includes('node_modules/zod/v4/core/json-schema-processors')
  || source.includes('node_modules/zod/v4/core/to-json-schema')
));
if (jsonSchemaModules.length > 0) {
  failures.push(`convertisseurs JSON Schema inutiles sur le chemin public : ${jsonSchemaModules.join(', ')}`);
}

let initialGzipBytes = 0;
for (const file of initialFiles) {
  initialGzipBytes += gzipSync(readFileSync(join(DIST, 'assets', file))).length;
}
const initialGzipKo = initialGzipBytes / 1024;
// Ratchet mesure apres decoupage : 217,1 Ko. Marge de 6 % maximum,
// toute regression au-dela de 230 Ko doit etre explicitement arbitree.
const BUDGET_GZIP_KO = 230;
if (initialGzipKo > BUDGET_GZIP_KO) {
  failures.push(`budget initial depasse : ${initialGzipKo.toFixed(1)} Ko gzip > ${BUDGET_GZIP_KO} Ko`);
}

console.log(`Entree : ${entryFile}`);
console.log(`Chemin initial : ${initialFiles.length} fichiers JS, ${initialGzipKo.toFixed(1)} Ko gzip`);
console.log(`Modules dans l entree : ${entrySources.length}`);
console.log(`Modules dans le chemin initial : ${initialSources.length}`);

if (failures.length > 0) {
  console.error(`AUDIT BUNDLE PUBLIC ECHEC :\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('AUDIT BUNDLE PUBLIC OK');
