import { test, expect } from '@playwright/test';

// Les requetes interceptees par un service worker ne passent pas par
// page.route : on le bloque pour temporiser le chunk de facon deterministe.
test.use({ serviceWorkers: 'block' });

test('une route paresseuse annonce son chargement sans warning HydrateFallback', async ({ page }) => {
  const warnings: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'warning' && message.text().includes('HydrateFallback')) {
      warnings.push(message.text());
    }
  });

  let releaseChunk!: () => void;
  let markChunkIntercepted!: () => void;
  const chunkGate = new Promise<void>((resolve) => { releaseChunk = resolve; });
  const chunkIntercepted = new Promise<void>((resolve) => { markChunkIntercepted = resolve; });

  await page.route('**/src/app/pages/auth/RegisterPage.tsx*', async (route) => {
    markChunkIntercepted();
    await chunkGate;
    await route.continue();
  });

  const navigation = page.goto('/auth/register', { waitUntil: 'domcontentloaded' });
  try {
    await chunkIntercepted;
    await expect(
      page.getByRole('status', { name: 'Chargement de la page' }),
      'le chunk est volontairement bloque : un chargement accessible doit rester visible',
    ).toBeVisible({ timeout: 5_000 });
  } finally {
    releaseChunk();
    await navigation.catch(() => undefined);
  }

  await expect(page.getByRole('heading', { level: 1, name: 'Créer un compte' })).toBeVisible();
  expect(warnings, 'React Router ne doit plus reclamer de HydrateFallback').toEqual([]);
});
