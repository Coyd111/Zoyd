import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';

const ROOT = process.cwd();
const CODE_EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js'];

type Graph = Map<string, Set<string>>;

function collectSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return collectSources(path);
    if (!CODE_EXTENSIONS.includes(extname(entry.name))) return [];
    if (/\.(?:test|spec)\.[^.]+$|\.d\.[^.]+$/.test(entry.name)) return [];
    return [path];
  });
}

function specifiers(source: string): string[] {
  const clean = source
    // Les commentaires de ligne d'abord : `(/api/admin/*)` ne doit pas etre
    // confondu avec l'ouverture d'un commentaire de bloc.
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const staticImports = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;]*?['"]([^'"]+)['"]/g;
  const dynamicImports = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  return [...clean.matchAll(staticImports), ...clean.matchAll(dynamicImports)].map((match) => match[1]);
}

function resolveSpecifier(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(from), specifier);
  const candidates = [
    base,
    ...CODE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...CODE_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Candidat suivant : un import peut omettre son extension ou viser un index.
    }
  }
  return null;
}

function buildGraph(entryDirectory: string): Graph {
  const files = collectSources(entryDirectory);
  const graph: Graph = new Map(files.map((file) => [file, new Set<string>()]));
  for (const file of files) {
    const dependencies = new Set<string>();
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      const dependency = resolveSpecifier(file, specifier);
      if (dependency && graph.has(dependency)) dependencies.add(dependency);
    }
    graph.set(file, dependencies);
  }
  return graph;
}

function findCycles(graph: Graph): string[][] {
  let nextIndex = 0;
  const indexes = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];

  function visit(node: string) {
    indexes.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const dependency of graph.get(node) ?? []) {
      if (!indexes.has(dependency)) {
        visit(dependency);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(dependency)!));
      } else if (onStack.has(dependency)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indexes.get(dependency)!));
      }
    }

    if (lowLinks.get(node) !== indexes.get(node)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1 || graph.get(node)?.has(node)) cycles.push(component.sort());
  }

  for (const node of graph.keys()) {
    if (!indexes.has(node)) visit(node);
  }
  return cycles.sort((left, right) => left[0].localeCompare(right[0]));
}

function reachableFrom(graph: Graph, entry: string): Set<string> {
  const reachable = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (reachable.has(node)) continue;
    reachable.add(node);
    pending.push(...(graph.get(node) ?? []));
  }
  return reachable;
}

function projectPath(file: string): string {
  return relative(ROOT, file).replace(/\\/g, '/');
}

function formatCycles(cycles: string[][]): string[] {
  return cycles.map((cycle) => cycle.map(projectPath).join(' ↔ '));
}

function hasEdge(graph: Graph, from: string, to: string): boolean {
  return graph.get(resolve(ROOT, from))?.has(resolve(ROOT, to)) ?? false;
}

const frontend = buildGraph(resolve(ROOT, 'src'));
const backend = buildGraph(resolve(ROOT, 'server'));

describe('graphe des imports frontend', () => {
  it('analyse un graphe réel et détecte les cycles synthétiques', () => {
    expect(frontend.size).toBeGreaterThan(150);
    expect([...frontend.values()].reduce((total, edges) => total + edges.size, 0)).toBeGreaterThan(500);
    expect(specifiers([
      "// import fake from './fake';",
      "// Routes d'administration (/api/admin/*).",
      "import type { A } from './a';",
      "export * from './b';",
      "const module = await import('./c');",
      "import { buildMatchesCsv } from '../matches-csv.mjs';",
    ].join('\n')).sort()).toEqual(['../matches-csv.mjs', './a', './b', './c']);

    const synthetic: Graph = new Map([
      ['a.ts', new Set(['b.ts'])],
      ['b.ts', new Set(['a.ts'])],
      ['c.ts', new Set<string>()],
    ]);
    expect(findCycles(synthetic)).toEqual([['a.ts', 'b.ts']]);
  });

  it('ne contient aucun cycle, y compris via les imports de types', () => {
    expect(formatCycles(findCycles(frontend))).toEqual([]);
  });

  it('ne contient aucun module de production orphelin', () => {
    const reachable = reachableFrom(frontend, resolve(ROOT, 'src/main.tsx'));
    const orphans = [...frontend.keys()].filter((file) => !reachable.has(file)).map(projectPath);
    expect(orphans).toEqual([]);
  });

  it('fait dépendre les API wallet, social et match des types feuilles, pas des stores', () => {
    for (const [api, store, types] of [
      ['src/app/lib/walletApi.ts', 'src/app/stores/walletStore.ts', 'src/app/types/wallet.ts'],
      ['src/app/lib/socialApi.ts', 'src/app/stores/friendsStore.ts', 'src/app/types/social.ts'],
      ['src/features/match/lib/matchApi.ts', 'src/features/match/stores/matchStore.ts', 'src/app/types/match.ts'],
    ]) {
      expect(hasEdge(frontend, api, types), `${api} doit importer ${types}`).toBe(true);
      expect(hasEdge(frontend, api, store), `${api} ne doit plus importer ${store}`).toBe(false);
    }
  });

  it('interdit aux types et aux stores de dépendre des écrans', () => {
    const forbidden: string[] = [];
    for (const [file, dependencies] of frontend) {
      const path = projectPath(file);
      if (!path.startsWith('src/app/types/') && !path.startsWith('src/app/stores/')) continue;
      for (const dependency of dependencies) {
        const target = projectPath(dependency);
        if (target.startsWith('src/app/pages/') || /^src\/features\/[^/]+\/(?:pages|components)\//.test(target)) {
          forbidden.push(`${path} → ${target}`);
        }
        if (path.startsWith('src/app/types/') && (target.startsWith('src/app/stores/') || /src\/app\/lib\/[^/]+Api\.ts$/.test(target))) {
          forbidden.push(`${path} → ${target}`);
        }
      }
    }
    expect(forbidden).toEqual([]);
  });
});

describe('graphe des imports backend', () => {
  it('reste entièrement atteignable et acyclique', () => {
    expect(backend.size).toBeGreaterThanOrEqual(40);
    expect([...backend.values()].reduce((total, edges) => total + edges.size, 0)).toBeGreaterThan(150);
    expect(formatCycles(findCycles(backend))).toEqual([]);
    const reachable = reachableFrom(backend, resolve(ROOT, 'server/realtime-server.mjs'));
    const orphans = [...backend.keys()].filter((file) => !reachable.has(file)).map(projectPath);
    expect(orphans).toEqual([]);
  });

  it('préserve les frontières financières et les sens de dépendances', () => {
    expect(hasEdge(backend, 'server/persistence.mjs', 'server/payment-engine.mjs')).toBe(false);
    expect(hasEdge(backend, 'server/wallet-engine.mjs', 'server/payment-engine.mjs')).toBe(false);
    const forbidden: string[] = [];
    for (const [file, dependencies] of backend) {
      const path = projectPath(file);
      for (const dependency of dependencies) {
        const target = projectPath(dependency);
        if ((path === 'server/persistence.mjs' || /^server\/[^/]+-engine\.mjs$/.test(path)) && target.startsWith('server/routes/')) {
          forbidden.push(`${path} → ${target}`);
        }
      }
    }
    expect(forbidden).toEqual([]);
  });
});
