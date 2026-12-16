import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * La 404 servie directement par Vercel ne passe pas par React : ses
 * landmarks et son nom accessible doivent donc etre verifies dans public/.
 */
const html = readFileSync(resolve(process.cwd(), 'public/404.html'), 'utf8');

describe('404 statique — document autonome et accessible', () => {
  it('expose un titre principal et une zone main', () => {
    expect(html).toMatch(/<main\b/i);
    expect(html).toMatch(/<h1\b[^>]*>\s*404\s*<\/h1>/i);
  });

  it("empeche l'indexation et decrit l'erreur", () => {
    expect(html).toMatch(/<meta\s+name="robots"\s+content="noindex"/i);
    expect(html).toMatch(/<meta\s+name="description"\s+content="[^"]+"/i);
    expect(html).toContain("Cette page n'existe pas ou a été déplacée.");
  });

  it('rend le lien de retour visible au clavier', () => {
    expect(html).toContain('href="/"');
    expect(html).toContain('a:focus-visible');
  });
});
