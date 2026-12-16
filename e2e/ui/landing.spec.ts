import { test, expect } from '@playwright/test';

test.describe('Landing Page', () => {
  test('renders the landing page with ZOYD branding', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/ZOYD/i);
    await expect(page.locator('text=ZOYD').first()).toBeVisible();
  });

  test('displays platform feature cards', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('text=Wagers Sécurisés').first()).toBeVisible();
    await expect(page.locator('text=Arbitrage Rémunéré').first()).toBeVisible();
    await expect(page.locator('text=Mobile Money').first()).toBeVisible();
  });

  test('has working navigation links to auth pages', async ({ page }) => {
    await page.goto('/');
    const loginLink = page.locator('a[href="/auth/login"]').first();
    await expect(loginLink).toBeVisible();
    await loginLink.click();
    await expect(page).toHaveURL(/\/auth\/login/);
  });

  test('navigates to register page from landing', async ({ page }) => {
    await page.goto('/');
    const registerLink = page.locator('a[href="/auth/register"]').first();
    await expect(registerLink).toBeVisible();
    await registerLink.click();
    await expect(page).toHaveURL(/\/auth\/register/);
  });

  test('displays mode selection cards', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('text=Multijoueur').first()).toBeVisible();
    await expect(page.locator('text=Battle Royale').first()).toBeVisible();
  });

  test('le menu mobile expose son etat et se ferme par Echap avec retour du focus', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    const trigger = page.getByRole('button', { name: 'Ouvrir le menu' });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toHaveAttribute('aria-controls', 'navigation-mobile');
    await trigger.click();

    await expect(page.getByRole('button', { name: 'Fermer le menu' })).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#navigation-mobile')).toBeVisible();
    await page.keyboard.press('Escape');

    const closedTrigger = page.getByRole('button', { name: 'Ouvrir le menu' });
    await expect(closedTrigger).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#navigation-mobile')).toHaveCount(0);
    await expect(closedTrigger).toBeFocused();
  });

  test('displays the ticker items', async ({ page }) => {
    await page.goto('/');
    // P15 C7 (audit-3) : « body truthy » n'affirmait rien — le marquee
    // (LANDING_TICKER_ITEMS, competition.ts:128, rendu LandingPage.tsx:276-285)
    // pouvait disparaitre sans que le test ne devienne rouge.
    await expect(page.getByText('Profil joueur unique').first()).toBeVisible();
    await expect(page.getByText('Wallet ZC').first()).toBeVisible();
  });
});
