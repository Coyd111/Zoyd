import { test, expect } from '@playwright/test';

// Smoke PWA de production, entierement en lecture : aucun abonnement push et
// aucune donnee joueur n'est cree. La notification est locale et fermee.
test.beforeAll(async () => {
  if (process.env.ZOYD_ALLOW_LIVE_TESTS !== '1') {
    throw new Error('Refus de lancer un test LIVE sans ZOYD_ALLOW_LIVE_TESTS=1.');
  }
});

test('PWA — shell, vie privee des caches, notification locale et hors ligne', async ({ page, context }) => {
  test.setTimeout(240_000);
  const origin = 'https://zoyd.vercel.app';
  await context.grantPermissions(['notifications']);

  const manifest = await page.request.get(`${origin}/manifest.json`);
  expect(manifest.status()).toBe(200);
  const manifestBody = await manifest.json();
  expect(manifestBody.name).toContain('ZOYD');
  expect(manifestBody.display).toBe('standalone');
  expect(manifestBody.icons.length).toBeGreaterThan(0);

  await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await expect(page.locator('h1').first()).toBeVisible({ timeout: 60_000 });
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (!registration.active) throw new Error('Service worker sans worker actif');
    if (registration.active.state !== 'activated') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30_000);
        registration.active?.addEventListener('statechange', () => {
          if (registration.active?.state === 'activated') {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    }
  });

  const notificationCheck = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    registration.active?.postMessage({
      type: 'SHOW_NOTIFICATION',
      payload: {
        title: 'ZOYD — smoke PWA',
        body: 'Notification locale de verification',
        tag: 'zoyd-smoke-pwa',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const notifications = await registration.getNotifications({ tag: 'zoyd-smoke-pwa' });
    const titles = notifications.map((notification) => notification.title);
    notifications.forEach((notification) => notification.close());

    // Diagnostic : si le handler applicatif ne montre rien, l'API native
    // permet de distinguer un bug ZOYD d'une limite du navigateur headless.
    let directTitles: string[] = [];
    if (Notification.permission === 'granted') {
      await registration.showNotification('ZOYD — smoke direct', { tag: 'zoyd-smoke-direct' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const direct = await registration.getNotifications({ tag: 'zoyd-smoke-direct' });
      directTitles = direct.map((notification) => notification.title);
      direct.forEach((notification) => notification.close());
    }
    return { titles, directTitles, permission: Notification.permission };
  });
  if (notificationCheck.permission === 'granted') {
    expect(notificationCheck.titles).toContain('ZOYD — smoke PWA');
  } else {
    test.info().annotations.push({
      type: 'Notification visuelle non verifiee',
      description: `Chromium headless impose Notification.permission=${notificationCheck.permission}, meme apres grantPermissions.`,
    });
  }

  await page.evaluate(async () => {
    await fetch('/api/stats', { cache: 'no-store' });
    await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
  });
  const cachedUrls = await page.evaluate(async () => {
    const names = await caches.keys();
    const entries = await Promise.all(names.map(async (name) => {
      const cache = await caches.open(name);
      const requests = await cache.keys();
      return requests.map((request) => request.url);
    }));
    return entries.flat();
  });
  expect(cachedUrls.some((url) => new URL(url).pathname.startsWith('/api/'))).toBe(false);
  expect(cachedUrls.some((url) => new URL(url).pathname === '/version.json')).toBe(false);

  // Le shell et ses chunks sont maintenant chauds. Le hors ligne doit servir
  // la landing, mais JAMAIS une ancienne reponse d'API.
  await context.setOffline(true);
  try {
    await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 30_000 });
    const offlineApi = await page.evaluate(async () => {
      const response = await fetch('/api/stats');
      return { status: response.status, body: await response.json() };
    });
    expect(offlineApi.status).toBe(503);
    expect(offlineApi.body.code).toBe('OFFLINE');
  } finally {
    await context.setOffline(false);
  }
});
