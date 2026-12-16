/**
 * server/persistence-admin-2fa.mjs - Persistance chiffree du magasin 2FA admin.
 */
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { makeError } from './utils.mjs';
import { encryptSecret, decryptSecret, isSecretCryptoConfigured } from './secret-crypto.mjs';
import { sbSelect, sbUpsert } from './persistence-supabase.mjs';

const log = createLogger('persistence');

export const saveAdminTotpSecret = async (userId, secret, enabled = false) => {
  // CRITIQUE : un secret 2FA perdu au redémarrage verrouille l'admin hors de
  // toutes les routes d'administration, sans aucun moyen de le récupérer.
  // Le secret est ecrit CHIFFRE (AES-256-GCM, format auto-descriptible v1:) ;
  // en production sans ZOYD_2FA_ENC_KEY, encryptSecret REFUSE (jamais en clair).
  const { value } = encryptSecret(secret);
  const saved = await sbUpsert('admin_2fa_secrets', { user_id: userId, secret: value, enabled });
  if (supabase && !saved) {
    throw makeError('SERVER_BUSY', 'Sauvegarde 2FA impossible, réessaie dans un instant.');
  }
};

export const loadAdminTotpSecrets = async () => {
  const result = new Map();
  let migrates = 0;
  try {
    const rows = await sbSelect('admin_2fa_secrets');
    if (rows) {
      for (const row of rows) {
        const { plaintext, wasEncrypted, error } = decryptSecret(row?.secret);
        if (error) {
          // Ligne indigeste (cle absente/alteree) : on saute, on ne fabrique
          // JAMAIS de secret. L'admin devra se re-enroler. Log explicite.
          log.error('Secret 2FA ignoré (indechiffrable), re-enrolez ce compte admin.', { userId: row?.user_id });
          continue;
        }
        result.set(row.user_id, { secret: plaintext, enabled: row.enabled, verifiedAt: null });
        if (!wasEncrypted && isSecretCryptoConfigured()) {
          // Auto-migration silencieuse : la ligne legacy en clair est re-ecrite
          // chiffree au premier demarrage, sans downtime ni action manuelle.
          const { value } = encryptSecret(plaintext);
          const rewritten = await sbUpsert('admin_2fa_secrets', { user_id: row.user_id, secret: value, enabled: row.enabled });
          if (rewritten) migrates += 1;
        }
      }
    }
  } catch { /* table may not exist yet */ }
  if (migrates > 0) {
    log.info(`Secrets 2FA migrés vers le chiffrement au repos : ${migrates}`);
  }
  return result;
};

// Miroir de `probeLoginAttemptsTable` : la lecture des secrets 2FA tolerate
// l'absence de table (premier deploiement), mais aucune erreur remonte alors —
// et l'ecriture du secret peut echouer en silence (03-securite.md 16.9). Sans
// sonde, une table manquante ne produitait AUCUN signal jusqu'au redemarrage
// qui vide le Map memoire et verrouille l'admin hors des routes sensibles.
// L'etat est expose via `getHealthInfo`, verifiable SANS connexion SQL.
let adminTotpPersisted = null; // null = pas encore sonde
let adminTotpError = null;

export const getAdminTotpHealth = () => ({
  persisted: adminTotpPersisted,
  error: adminTotpError,
});

const probeAdminTotpTable = async () => {
  if (!supabase) { adminTotpPersisted = false; return; }
  try {
    const { count, error } = await supabase
      .from('admin_2fa_secrets')
      .select('user_id', { count: 'exact' })
      .limit(1);
    adminTotpPersisted = !error;
    adminTotpError = error?.message || null;
    if (error) {
      log.warn('Table admin_2fa_secrets absente : secret 2FA NON persiste (migration en attente).', { message: error.message });
    } else {
      // Le nombre de lignes distingue « table creee et vide » de « table en
      // service » : sans lui, un booleen ne prouve que la presence.
      log.info('Table admin_2fa_secrets présente : secret 2FA persisté.', { rows: Number.isFinite(count) ? count : null });
    }
  } catch (err) {
    adminTotpPersisted = false;
    adminTotpError = err?.message || null;
    log.warn('Sonde admin_2fa_secrets impossible', { message: err?.message });
  }
};

// ─── Sanctions (moderation) ─────────────────────────────────────────────────
// Map en memoire par joueur, rechargee au demarrage : c'est ce qui rend
// l application immediate, sans requete en base a chaque appel authentifie.

export { probeAdminTotpTable };
