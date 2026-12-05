/**
 * payoutOperators.ts - operateurs Mobile Money par pays (miroir serveur).
 *
 * Liste des operateurs de paiement, de leur logo, de leurs couleurs et des
 * pays ou ils sont disponibles. Utilisee pour filtrer les methodes de
 * retrait selon le pays du joueur.
 *
 * INVARIANT : cette liste est un MIROIR de PAYOUT_COUNTRY_CONFIG cote
 * serveur. Toute divergence fait afficher au joueur un operateur que le
 * serveur refuse (ou pire, cache un operateur disponible).
 * INVARIANT : les codes operateur sont ceux du prestataire : ils sont
 * compares a la reponse serveur, ils ne sont pas arbitraires.
 * PIEGE : isAnySupportedPhone sert a desactiver le retrait pour un numero
 * non eligible. Ne pas deplacer la verification au serveur : le joueur verrait
 * un formulaire valide qui echoue a l'envoi.
 * PIEGE : un logo absent ne doit pas casser l'affichage : le badge texte
 * stylise est le repli prevu.
 */
// Opérateurs Mobile Money par pays (miroir de PAYOUT_COUNTRY_CONFIG côté serveur).
// Modes FedaPay vérifiés dans la doc : mtn_open/moov/sbin (BJ), mtn_ci/moov_ci/
// orange_ci/wave_ci (CI), orange_sn/wave_sn (SN), moov_tg/togocel (TG).

// PIEGE : les logos viennent du MANIFESTE des visuels, pas d un chemin
// ecrit en dur : un logo declare mais absent doit pouvoir disparaitre
// sans casser la page (le badge texte est le repli prevu).
import { urlIllustration } from '../app/lib/illustrations';

export interface PayoutOperator {
  id: string;
  name: string;
  /** URL du vrai logo (catalogue des visuels). Absent = badge texte stylé. */
  logo?: string;
  /** Couleur de fond du badge (fallback + fond logo) */
  bg: string;
  /** Couleur du texte du badge fallback */
  fg: string;
  /** Wordmark affiché si pas de logo */
  mark: string;
}

export interface PayoutCountry {
  iso: string;
  label: string;
  prefix: string;
  /** Nombre de chiffres ATTENDUS apres l'indicatif pays. */
  localLength: number;
  /** Longueurs historiques encore acceptees (plan de numerotation precedent). */
  legacyLengths?: number[];
  placeholder: string;
  operators: PayoutOperator[];
}

export const PAYOUT_COUNTRIES: Record<string, PayoutCountry> = {
  // BENIN : 10 chiffres depuis le 30 novembre 2024 (ARCEP), le prefixe `01`
  // ayant ete ajoute devant tous les numeros existants. L'UIT precise que le
  // `0` initial est obligatoire depuis l'etranger. Le format 8 chiffres reste
  // accepte pour les enregistrements anterieurs a la migration.
  bj: {
    iso: 'bj',
    label: 'Bénin',
    prefix: '+229',
    localLength: 10,
    legacyLengths: [8],
    placeholder: '+229 01 61 00 00 01',
    operators: [
      { id: 'MTN MoMo', name: 'MTN MoMo', logo: urlIllustration('logo-mtn') || '', bg: '#FFCC00', fg: '#000000', mark: 'MTN' },
      { id: 'Moov Money', name: 'Moov Money', bg: '#009EE2', fg: '#FFFFFF', mark: 'moov' },
      { id: 'Celtiis', name: 'Celtiis', logo: urlIllustration('logo-celtiis') || '', bg: '#FFFFFF', fg: '#0077B6', mark: 'celtiis' },
    ],
  },
  ci: {
    iso: 'ci',
    label: "Côte d'Ivoire",
    prefix: '+225',
    localLength: 10,
    placeholder: '+225 07 00 00 00 00',
    operators: [
      { id: 'MTN MoMo', name: 'MTN MoMo', logo: urlIllustration('logo-mtn') || '', bg: '#FFCC00', fg: '#000000', mark: 'MTN' },
      { id: 'Moov Money', name: 'Moov Money', bg: '#009EE2', fg: '#FFFFFF', mark: 'moov' },
      { id: 'Orange Money', name: 'Orange Money', logo: urlIllustration('logo-orange') || '', bg: '#000000', fg: '#FFFFFF', mark: 'Orange' },
      { id: 'Wave', name: 'Wave', logo: urlIllustration('logo-wave') || '', bg: '#FFFFFF', fg: '#0A0A0A', mark: 'wave' },
    ],
  },
  sn: {
    iso: 'sn',
    label: 'Sénégal',
    prefix: '+221',
    localLength: 9,
    placeholder: '+221 77 000 00 00',
    operators: [
      { id: 'Orange Money', name: 'Orange Money', logo: urlIllustration('logo-orange') || '', bg: '#000000', fg: '#FFFFFF', mark: 'Orange' },
      { id: 'Wave', name: 'Wave', logo: urlIllustration('logo-wave') || '', bg: '#FFFFFF', fg: '#0A0A0A', mark: 'wave' },
    ],
  },
  tg: {
    iso: 'tg',
    label: 'Togo',
    prefix: '+228',
    localLength: 8,
    placeholder: '+228 90 00 00 00',
    operators: [
      { id: 'Moov Money', name: 'Moov Money', bg: '#009EE2', fg: '#FFFFFF', mark: 'moov' },
      { id: 'Togocel', name: 'Togocel', bg: '#E30613', fg: '#FFFFFF', mark: 'Tg' },
    ],
  },
};

const NAME_TO_ISO: Record<string, string> = {
  benin: 'bj',
  bj: 'bj',
  "cote d'ivoire": 'ci',
  'côte d’ivoire': 'ci',
  ci: 'ci',
  senegal: 'sn',
  'sénégal': 'sn',
  sn: 'sn',
  togo: 'tg',
  tg: 'tg',
};

/**
 * Normalise le pays du profil (nom FR ou iso) vers sa config payout, ou null si non supporté.
 *
 * Insensible aux accents et aux apostrophes : la table mélangeait `benin`
 * (sans accent) et `sénégal` (avec), donc un profil enregistré sous « Bénin » —
 * la forme affichée dans l'interface — renvoyait `null` et le joueur lisait
 * « Retraits bientôt disponibles pour ton pays ». Même règle que
 * `normalizePayoutCountry` côté serveur.
 */
export const getPayoutCountry = (country: string | undefined | null): PayoutCountry | null => {
  if (!country) return null;
  const key = country
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’'`´]/g, "'")
    .replace(/\s+/g, ' ');
  const iso = NAME_TO_ISO[key];
  return (iso && PAYOUT_COUNTRIES[iso]) || null;
};

/**
 * Un numéro est-il recevable pour un pays donné ?
 *
 * Miroir EXACT de `parsePhoneForFedaPay` côté serveur. Sans ce miroir, le
 * front acceptait des numéros que le serveur refuse : `+2290165240654` passait
 * les trois validations d'entrée (inscription `.min(8)`, paramètres
 * `/^\+?[\d\s-]{7,15}$/`, retrait `length < 8`) et n'échouait qu'au moment du
 * payout, devant un bandeau d'erreur server incompréhensible.
 *
 * Dix chiffres après `+229` alors qu'un mobile béninois en compte huit : le
 * compte était alors stocké avec un numéro que ZOYD ne pouvait jamais payer.
 */
export const isValidPhoneForCountry = (rawPhone: string, country: PayoutCountry | null): boolean => {
  if (!country || !rawPhone) return false;
  const cleaned = rawPhone.replace(/[\s\-().]/g, '');
  if (!cleaned) return false;
  // `prefix` vaut « +229 » côté front mais « 229 » côté serveur. L'utiliser tel
  // quel produisait `^\+?+229` → SyntaxError « Nothing to repeat » au premier
  // appel. On ne garde donc que les chiffres de l'indicatif.
  const prefixDigits = (country.prefix || '').replace(/\D/g, '');
  const lengths = [country.localLength, ...(country.legacyLengths || [])];
  return lengths.some((len) => (
    (prefixDigits && new RegExp(`^\\+?${prefixDigits}(\\d{${len}})$`).test(cleaned))
    || new RegExp(`^\\d{${len}}$`).test(cleaned)
  ));
};

/**
 * Le numéro correspond-il à AU MOINS UN pays de retrait ?
 *
 * Pour les champs de profil (inscription, paramètres) : on ne veut pas
 * imposer un pays, seulement écarter les formats manifestement faux. Un joueur
 * peut enregistrer un numéro ivoirien tout en ayant le pays Bénin.
 */
export const isAnySupportedPhone = (rawPhone: string): boolean => {
  const value = (rawPhone || '').trim();
  if (!value) return false;
  return Object.values(PAYOUT_COUNTRIES).some((country) => isValidPhoneForCountry(value, country));
};

/** Retourne le pays de retrait auquel appartient un numero, sinon null. */
export const getSupportedPhoneCountry = (rawPhone: string): PayoutCountry | null => {
  const value = (rawPhone || '').trim();
  if (!value) return null;
  return Object.values(PAYOUT_COUNTRIES).find((country) => isValidPhoneForCountry(value, country)) || null;
};

export const getPhoneCountryMismatch = (
  rawPhone: string,
  countryName: string | undefined,
): { phoneCountry: PayoutCountry; accountCountry: PayoutCountry; message: string } | null => {
  const phoneCountry = getSupportedPhoneCountry(rawPhone);
  const accountCountry = getPayoutCountry(countryName);
  if (!phoneCountry || !accountCountry || phoneCountry.iso === accountCountry.iso) return null;
  return {
    phoneCountry,
    accountCountry,
    message: `Le numero correspond a ${phoneCountry.label}, mais le pays du compte est ${accountCountry.label}. Aligne le pays du profil ou utilise un numero ${accountCountry.prefix}.`,
  };
};

/** Message d'erreur utilisable tel quel dans un toast. */
export const phoneFormatError = (country?: PayoutCountry | null): string =>
  country
    ? `Numéro invalide. Format attendu : ${country.prefix} suivi de ${country.localLength} chiffres (ex. ${country.placeholder}).`
    : 'Numéro de téléphone invalide.';

/**
 * Met en forme un numéro pendant la saisie, par groupes de deux.
 *
 * Le pavé numérique d'un téléphone n'a PAS de touche espace. Or le
 * placeholder affichait `+229 01 61 00 00 01` : le joueur ne pouvait donc pas
 * taper l'exemple qu'on lui montrait, et les trois validations acceptaient
 * pourtant les espaces. On applique donc le format tout seul : le joueur tape
 * uniquement des chiffres, l'affichage reste lisible.
 *
 * `+2290165240654` → `+229 01 65 24 06 54`
 * `0165240654`     → `01 65 24 06 54`
 */
export const formatPhoneInput = (raw: string, country?: PayoutCountry | null): string => {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  // `(+229)` ou `00229` : le `+` n'est pas forcément le premier caractère.
  const withPlus = trimmed.includes('+') || /^\s*00/.test(trimmed);

  let digits = trimmed.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!digits) return withPlus ? '+' : '';

  const prefixDigits = (country?.prefix || '').replace(/\D/g, '');
  // L'indicatif n'est traité comme tel que lorsqu'il est ENTIEREMENT saisi.
  // Sinon, taper « +2 » injecterait « +229 » devant : le champ réécrivait la
  // saisie en cours et le joueur perdait le focus de ce qu'il tapes.
  const hasFullPrefix = Boolean(prefixDigits) && digits.startsWith(prefixDigits);
  const rest = hasFullPrefix ? digits.slice(prefixDigits.length) : digits;
  const groups = (rest.match(/.{1,2}/g) || []).join(' ');

  if (!rest) return hasFullPrefix ? `+${prefixDigits}` : (withPlus ? '+' : '');
  if (hasFullPrefix) return `+${prefixDigits} ${groups}`;
  // Indicatif encore incomplet : pas d'espace après le « + ».
  return withPlus ? `+${groups}` : groups;
};
