export type PayoutCountryIso = 'bj' | 'ci' | 'sn' | 'tg';

export interface PayoutCountryConfig {
  prefix: string;
  localLength: number;
  legacyLengths?: number[];
  label: string;
  operators: Record<string, string>;
}

export const PAYOUT_COUNTRY_CONFIG: Record<PayoutCountryIso, PayoutCountryConfig>;

export function normalizePayoutCountry(country?: string | null): PayoutCountryIso | null;

export function parsePhoneForFedaPay(
  rawPhone: string,
  countryIso?: string,
): { number: string; country: string };

export function isAnySupportedPhone(rawPhone: string): boolean;

export function getSupportedPhoneCountry(rawPhone: string): PayoutCountryIso | null;

export function getPhoneCountryMismatch(
  rawPhone: string,
  country?: string,
): { phoneIso: PayoutCountryIso; countryIso: PayoutCountryIso; message: string } | null;

export function phoneFormatError(countryIso: string): string;

export function phoneFormatErrorAll(): string;
