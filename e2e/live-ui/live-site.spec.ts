import { test, expect } from '@playwright/test';

// ─── Garde-fou PRODUCTION ────────────────────────────────────────────────────
// Ce fichier vise zoyd.vercel.app. Sans intention explicite, il ne s'exécute
// pas : `playwright test` sans `--project` touchait la production par défaut,
// parce que ce projet était simplement dans la liste.
test.beforeAll(async () => {
  if (process.env.ZOYD_ALLOW_LIVE_TESTS !== '1') {
    throw new Error(
      'Refus de lancer un test LIVE sur la PRODUCTION.\n'
      + 'Relancer avec : ZOYD_ALLOW_LIVE_TESTS=1 pnpm test:e2e:live-ui',
    );
  }
});

test.describe('LIVE — Landing Page', () => {
  test('renders with ZOYD branding', async ({ page }) => {
    await page.goto('/', { timeout: 30000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
    await page.waitForTimeout(3000);
    const body = await page.locator('body').textContent();
    expect(body).toContain('ZOYD');
  });

  test('displays feature cards', async ({ page }) => {
    await page.goto('/', { timeout: 30000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
    await page.waitForTimeout(3000);
    const body = await page.locator('body').textContent();
    expect(body).toMatch(/Wagers|Sécurisés|Arbitrage|Wallet/i);
  });

  test('has login link', async ({ page }) => {
    await page.goto('/');
    const loginLink = page.locator('a[href="/auth/login"]').first();
    await expect(loginLink).toBeVisible({ timeout: 10000 });
    await loginLink.click();
    await expect(page).toHaveURL(/\/auth\/login/);
  });

  test('has register link', async ({ page }) => {
    await page.goto('/');
    const registerLink = page.locator('a[href="/auth/register"]').first();
    await expect(registerLink).toBeVisible({ timeout: 10000 });
    await registerLink.click();
    await expect(page).toHaveURL(/\/auth\/register/);
  });
});

test.describe('LIVE — Login Page', () => {
  test('renders login form', async ({ page }) => {
    await page.goto('/auth/login');
    await expect(page.locator('input[name="emailOrPseudo"]').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('input[name="password"]').first()).toBeVisible();
  });

  test('shows error for wrong credentials', async ({ page }) => {
    await page.goto('/auth/login');
    await page.locator('input[name="emailOrPseudo"]').fill('FakeUser999');
    await page.locator('input[name="password"]').fill('WrongPass123!');
    // PIEGE : le libelle du bouton est « SE CONNECTER » (un VERBE : un
    // bouton porte une action). « CONNEXION » designait la PAGE, et le
    // joueur ne savait pas s'il cliquait ou non.
    await page.locator('button[type="submit"]:has-text("SE CONNECTER")').click();
    await page.waitForTimeout(5000);
    const url = page.url();
    expect(url).toContain('/auth/login');
  });

  test('has link to register', async ({ page }) => {
    await page.goto('/auth/login');
    const registerLink = page.locator('a[href="/auth/register"]').first();
    await expect(registerLink).toBeVisible({ timeout: 10000 });
  });
});

test.describe('LIVE — Register Page', () => {
  test('renders register form', async ({ page }) => {
    await page.goto('/auth/register');
    await expect(page.locator('input[name="pseudo"]').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('input[name="email"]').first()).toBeVisible();
    await expect(page.locator('input[name="password"]').first()).toBeVisible();
  });

  test('has link to login', async ({ page }) => {
    await page.goto('/auth/register');
    const loginLink = page.locator('a[href="/auth/login"]').first();
    await expect(loginLink).toBeVisible({ timeout: 10000 });
  });

  test('validates short pseudo', async ({ page }) => {
    await page.goto('/auth/register');
    await page.locator('input[name="pseudo"]').fill('ab');
    await page.locator('button[type="submit"]').first().click();
    await page.waitForTimeout(1000);
    const body = await page.locator('body').textContent();
    expect(body).toMatch(/3|caractère|minimum/i);
  });
});

test.describe('LIVE — Protected Routes', () => {
  // /wallet et /mj sont sous AppLayout, qui redirige un anonyme vers le
  // login. /dashboard n'est pas une route : en navigation directe Vercel sert
  // public/404.html avec un VRAI statut 404, sans demarrer la SPA.
  test('dashboard unknown route shows the static 404 page', async ({ page }) => {
    const response = await page.goto('/dashboard');
    expect(response?.status()).toBe(404);
    await expect(page.locator('main').getByRole('heading', { level: 1, name: '404' })).toBeVisible({ timeout: 30_000 });
  });

  test('wallet redirects to login', async ({ page }) => {
    await page.goto('/wallet');
    await expect(page).toHaveURL(/\/auth\/login/, { timeout: 30_000 });
  });

  test('mj redirects to login', async ({ page }) => {
    await page.goto('/mj');
    await expect(page).toHaveURL(/\/auth\/login/, { timeout: 30_000 });
  });
});

test.describe('LIVE — SPA Routing', () => {
  test('all main routes return 200', async ({ page }) => {
    const routes = ['/', '/auth/login', '/auth/register'];
    for (const route of routes) {
      const res = await page.goto(route);
      expect(res?.status()).toBe(200);
    }
  });

  test('unknown route shows the static 404 page with HTTP 404', async ({ page }) => {
    const response = await page.goto('/this-does-not-exist-xyz');
    expect(response?.status()).toBe(404);
    await expect(page.locator('main').getByRole('heading', { level: 1, name: '404' })).toBeVisible({ timeout: 30_000 });
  });
});

test.describe('LIVE — Assets & Performance', () => {
  test('main JS bundle loads', async ({ page }) => {
    const res = await page.goto('/');
    expect(res?.status()).toBe(200);
    const scripts = await page.locator('script').count();
    expect(scripts).toBeGreaterThan(0);
  });

  test('CSS loads', async ({ page }) => {
    const res = await page.goto('/');
    expect(res?.status()).toBe(200);
    const stylesheets = await page.locator('link[rel="stylesheet"]').count();
    expect(stylesheets).toBeGreaterThan(0);
  });

  test('la page d\'accueil se charge et monte sans erreur JS', async ({ page }) => {
    // Ce test affirmait `expect(true).toBe(true)` : il ne verifiait rien et
    // laisait passer une home blanche ou une exception au montage.
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto('/');
    await expect(page.locator('#root')).toBeVisible();
    await page.waitForLoadState('domcontentloaded');

    expect(pageErrors, `erreurs JS au montage : ${pageErrors.join(' | ')}`).toEqual([]);
  });
});
