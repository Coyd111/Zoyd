import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { setImmediate as flushImmediate } from 'node:timers/promises';

const SOURCE = fs.readFileSync(path.resolve('public/sw.js'), 'utf8');

const createHarness = () => {
  const listeners = new Map();
  const stores = new Map();
  const showNotification = vi.fn(async () => undefined);
  const getCache = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const cacheApi = (name) => ({
    put: vi.fn(async (request, response) => {
      getCache(name).set(request.url, response.clone());
    }),
  });
  const caches = {
    open: vi.fn(async (name) => cacheApi(name)),
    keys: vi.fn(async () => [...stores.keys()]),
    delete: vi.fn(async (name) => stores.delete(name)),
    match: vi.fn(async (request) => {
      for (const store of stores.values()) {
        const response = store.get(request.url);
        if (response) return response.clone();
      }
      return undefined;
    }),
  };
  const self = {
    location: { origin: 'https://zoyd.test' },
    registration: { showNotification },
    clients: { claim: vi.fn(async () => undefined) },
    skipWaiting: vi.fn(async () => undefined),
    addEventListener: vi.fn((type, listener) => listeners.set(type, listener)),
  };
  const context = vm.createContext({
    self,
    caches,
    fetch: vi.fn(),
    Request,
    Response,
    URL,
    JSON,
    console,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(SOURCE, context);

  const dispatch = async (type, event = {}) => {
    let responsePromise;
    const pending = [];
    event.waitUntil = (promise) => pending.push(Promise.resolve(promise));
    event.respondWith = (promise) => { responsePromise = Promise.resolve(promise); };
    listeners.get(type)(event);
    const response = responsePromise ? await responsePromise : undefined;
    await Promise.all(pending);
    return response;
  };

  return { self, caches, stores, getCache, showNotification, dispatch, context };
};

describe('service worker — cycle de vie et caches', () => {
  it('conserve les deux caches courants et les caches des autres applications', async () => {
    const harness = createHarness();
    for (const name of ['zoyd-v6', 'zoyd-assets-v3', 'zoyd-v5', 'autre-application']) {
      harness.getCache(name);
    }

    await harness.dispatch('activate');

    expect([...harness.stores.keys()].sort()).toEqual([
      'autre-application',
      'zoyd-assets-v3',
      'zoyd-v6',
    ]);
  });

  it('revalide un asset dans le cache dynamique dont il provient', async () => {
    const harness = createHarness();
    const request = new Request('https://zoyd.test/assets/app-abc123.js');
    harness.getCache('zoyd-assets-v3').set(request.url, new Response('ancien'));
    harness.context.fetch = vi.fn(async () => new Response('nouveau', { status: 200 }));

    const response = await harness.dispatch('fetch', { request });
    await flushImmediate();
    await flushImmediate();

    expect(await response.text()).toBe('ancien');
    expect(await harness.getCache('zoyd-assets-v3').get(request.url).text()).toBe('nouveau');
    expect(harness.getCache('zoyd-v6').has(request.url)).toBe(false);
  });

  it('affiche une notification locale demandee par message', async () => {
    const harness = createHarness();
    await harness.dispatch('message', {
      data: {
        type: 'SHOW_NOTIFICATION',
        payload: { title: 'Test ZOYD', body: 'Corps', tag: 'test-local' },
      },
    });

    expect(harness.showNotification).toHaveBeenCalledWith('Test ZOYD', expect.objectContaining({
      body: 'Corps',
      tag: 'test-local',
    }));
  });
});

describe('service worker — enregistrement unique', () => {
  it("ne conserve ni inclusion ni script d'enregistrement redondant", () => {
    const index = fs.readFileSync(path.resolve('index.html'), 'utf8');
    expect(index).not.toContain('/sw-register.js');
    expect(fs.existsSync(path.resolve('public/sw-register.js'))).toBe(false);
  });
});
