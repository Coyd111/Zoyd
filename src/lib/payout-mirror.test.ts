import { describe, expect, it } from 'vitest';
import {
  PAYOUT_COUNTRY_CONFIG,
  normalizePayoutCountry,
  parsePhoneForFedaPay,
  type PayoutCountryConfig,
} from '../../server/payout-countries.mjs';
import {
  getPayoutCountry,
  isValidPhoneForCountry,
  PAYOUT_COUNTRIES,
  type PayoutCountry,
} from './payoutOperators';

/**
 * Compare uniquement le contrat partage : le serveur reste proprietaire des
 * codes FedaPay et traduit les libelles affiches par le front en modes payout.
 */
const divergencesCatalogue = (
  serveur: Record<string, PayoutCountryConfig>,
  frontend: Record<string, PayoutCountry>,
): string[] => {
  const problemes: string[] = [];
  const isosServeur = Object.keys(serveur).sort();
  const isosFront = Object.keys(frontend).sort();
  if (JSON.stringify(isosServeur) !== JSON.stringify(isosFront)) {
    problemes.push(`pays differents : serveur=${isosServeur.join(',')} front=${isosFront.join(',')}`);
  }

  for (const iso of isosServeur) {
    const coteServeur = serveur[iso];
    const coteFront = frontend[iso];
    if (!coteFront) continue;
    if (coteFront.iso !== iso) problemes.push(`${iso} : iso front=${coteFront.iso}`);
    if (coteFront.label !== coteServeur.label) problemes.push(`${iso} : libelle divergent`);
    if (coteFront.prefix.replace(/\D/g, '') !== coteServeur.prefix.replace(/\D/g, '')) {
      problemes.push(`${iso} : indicatif divergent`);
    }
    if (coteFront.localLength !== coteServeur.localLength) problemes.push(`${iso} : longueur divergente`);
    if (JSON.stringify(coteFront.legacyLengths || []) !== JSON.stringify(coteServeur.legacyLengths || [])) {
      problemes.push(`${iso} : longueurs historiques divergentes`);
    }

    const nomsServeur = Object.keys(coteServeur.operators);
    const idsFront = coteFront.operators.map((operator) => operator.id);
    const nomsFront = coteFront.operators.map((operator) => operator.name);
    if (JSON.stringify(idsFront) !== JSON.stringify(nomsServeur)) {
      problemes.push(`${iso} : identifiants ou ordre des operateurs divergents`);
    }
    if (JSON.stringify(nomsFront) !== JSON.stringify(nomsServeur)) {
      problemes.push(`${iso} : libelles des operateurs divergents`);
    }
  }
  return problemes;
};

describe('Payout — le catalogue frontend est le miroir du serveur', () => {
  it('conserve les memes pays, indicatifs, longueurs et operateurs', () => {
    expect(divergencesCatalogue(PAYOUT_COUNTRY_CONFIG, PAYOUT_COUNTRIES)).toEqual([]);
  });

  it('accepte et refuse les memes numeros des deux cotes', () => {
    const cas = [
      ['+229 01 65 24 06 54', 'bj'],
      ['+22960000000', 'bj'],
      ['+225 07 00 00 00 00', 'ci'],
      ['+221 77 000 00 00', 'sn'],
      ['+228 90 00 00 00', 'tg'],
      ['+2290165240', 'bj'],
      ['+225070000000', 'ci'],
      ['+22177000000', 'sn'],
      ['+2289000000', 'tg'],
    ] as const;
    for (const [numero, iso] of cas) {
      const attendu = parsePhoneForFedaPay(numero, iso).number !== '';
      expect(isValidPhoneForCountry(numero, PAYOUT_COUNTRIES[iso]), `${iso} ${numero}`).toBe(attendu);
    }

    for (const pays of ['Bénin', "Côte d'Ivoire", 'Sénégal', 'Togo', 'France']) {
      expect(getPayoutCountry(pays)?.iso || null, pays).toBe(normalizePayoutCountry(pays));
    }
  });

  it('controle negatif : detecte un operateur retire et un indicatif altere', () => {
    const clone = structuredClone(PAYOUT_COUNTRIES);
    clone.bj.operators = clone.bj.operators.filter((operator) => operator.id !== 'Moov Money');
    clone.ci.prefix = '+999';
    const problemes = divergencesCatalogue(PAYOUT_COUNTRY_CONFIG, clone);
    expect(problemes).toContain('bj : identifiants ou ordre des operateurs divergents');
    expect(problemes).toContain('bj : libelles des operateurs divergents');
    expect(problemes).toContain('ci : indicatif divergent');
  });
});
