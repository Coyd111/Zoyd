/**
 * server/persistence-login-attempts.mjs - Verrouillage de connexion et MFA.
 */
import crypto from 'node:crypto';
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { getNow } from './utils.mjs';
import { sbDelete, sbFire, sbSelect, sbUpsert } from './persistence-supabase.mjs';

const log = createLogger('persistence');

export const getLoginAttemptsHealth = () => ({
  persisted: loginAttemptsPersisted,
  rows: loginAttemptsRows,
  error: loginAttemptsError,
});

export const MAX_LOGIN_ATTEMPTS = 5;

export const DUMMY_LOGIN_KEY = '__absent__';
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const loginAttempts = new Map(); // identifier -> { count, lockedUntil }

// ─── Verrouillage de connexion persiste ─────────────────────────────────────
//
// Le compteur vivait dans un Map local : chaque redeploiement Render le
// remettait a zero. Un attaquant pouvait doncessayer autant de mots de passe
// qu'il le voulait, soit en forcant des rededeploiements, soit simplement en
// attendant qu'un deploiement tombe au mauvais moment — 5 essais grants tous
// les 15 minutes n'etaient donc pas garantis.
//
// On persiste donc l'etat de verrouillage dans `login_attempts`, avec la
// CLE DE LA LIGNE = hash de l'identifiant. Jamais l'identifiant en clair :
// la table ne doit pas devenir un annuaire des identifiants essayes.
//
// Le cache memoire reste la source de lecture (chemin chaud) ; la base est
// la reference. Une lecture qui n'a pas encore vu la ligne ( premiere
// connexion apres un redemarrage) retombe sur le comportement d'avant, ce qui
// laisse au pire une fenetre de 5 essais — le meme ordre de grandeur qu'avant
// la correction.
const hashLockoutKey = (lookupKey) =>
  crypto.createHash('sha256').update(`zoyd-lockout:${lookupKey}`).digest('hex');

/**
 * La table `login_attempts` existe-t-elle ?
 *
 * Elle est creee par une migration manuelle (Supabase SQL editor) : le DDL n'est
 * pas accessible depuis l'API. Tant qu'elle manque, le verrouillage de
 * connexion fonctionne mais ne survit pas a un redemarrage — un attaquant
 * n'a qu'a attendre un deploiement pour repartir de zero.
 *
 * On expose cet etat dans `getHealthInfo` pour que la migration soit
 * verifiable SANS connexion SQL : `/api/health` suffit.
 */
let loginAttemptsPersisted = null; // null = pas encore sonde
let loginAttemptsRows = null;
let loginAttemptsError = null;

export const probeLoginAttemptsTable = async () => {
  if (!supabase) { loginAttemptsPersisted = false; return; }
  try {
    // `limit(1)` et non `head: true` : avec head, cette version du SDK
    // renvoie `error` mais laisse `count` vide, et le nombre de lignes — ce
    // qui distingue une table creee d'une table en service — restait
    // inexploitable. Une seule ligne ramenee, le compte exact est dans
    // l'en-tete Content-Range.
    const { count, error } = await supabase
      .from('login_attempts')
      .select('id', { count: 'exact' })
      .limit(1);
    loginAttemptsPersisted = !error;
    loginAttemptsRows = Number.isFinite(count) ? count : null;
    loginAttemptsError = error?.message || null;
    if (error) {
      log.warn('Table login_attempts absente : verrouillage de connexion NON persiste (migration en attente).', { message: error.message });
    } else {
      // Le nombre de lignes distingue « table creee et vide » de « table en
      // service » : sans lui, un booléen ne prouve que la presence, pas l'usage.
      log.info('Table login_attempts présente : verrouillage de connexion persisté.', { rows: loginAttemptsRows });
    }
  } catch (err) {
    loginAttemptsPersisted = false;
    loginAttemptsError = err?.message || null;
    log.warn('Sonde login_attempts impossible', { message: err?.message });
  }
};

// ─── BAIL DISTRIBUE DES TRAVAUX DE FOND ─────────────────────────────────────
//
// L'IMPLEMENTATION du bail vit dans `cron-lease.mjs` (module feuille : il
// importe `supabase.mjs` directement). Raison : `cron.mjs` est teste par
// plusieurs fichiers qui REMPLACENT `persistence.mjs` par un mock. Un bail
// loge ici aurait impose d ajouter l export a chacun de ces mocks, et le
// moindre oubli aurait casse des tests qui n ont rien a voir avec le sujet.
//
// La persistance n expose que l ETAT de la protection (pour `/api/health`),
// parce que l operateur doit pouvoir voir que la migration manque.
/** Lit l etat de verrouillage, en memoire d abord puis en base. */
export const readLoginAttempt = async (lookupKey) => {
  const cached = loginAttempts.get(lookupKey);
  if (cached) return cached;
  try {
    const rows = await sbSelect('login_attempts', { id: hashLockoutKey(lookupKey) });
    const row = rows?.[0];
    if (!row) return null;
    const restored = { count: Number(row.count) || 0, lockedUntil: row.locked_until ? new Date(row.locked_until).getTime() : null };
    loginAttempts.set(lookupKey, restored);
    return restored;
  } catch (err) {
    log.error('Erreur de lecture de login_attempts', { message: err?.message });
    return null;
  }
};

/** Ecrit l'etat de verrouillage. Fire-and-forget : un echec n'empeche pas l'authentification. */
export const writeLoginAttempt = (lookupKey, attempt) => {
  sbFire('writeLoginAttempt', () => sbUpsert('login_attempts', {
    id: hashLockoutKey(lookupKey),
    count: attempt.count,
    locked_until: attempt.lockedUntil ? new Date(attempt.lockedUntil).toISOString() : null,
    updated_at: getNow(),
  }));
};

export const setLoginAttempt = (lookupKey, attempt) => {
  loginAttempts.set(lookupKey, attempt);
};

export const clearLoginAttempt = (lookupKey) => {
  loginAttempts.delete(lookupKey);
  sbFire('clearLoginAttempt', () => sbDelete('login_attempts', { id: hashLockoutKey(lookupKey) }));
};

export const clearLoginAttempts = () => loginAttempts.clear();

// ─── Verrouillage 2FA admin (même table, autre namespace) ───────────────
// Le verify 2FA n'avait qu'un rate-limit par IP : un attaquant avec un mot
// de passe admin volé pouvait distribuer ses essais sur N IPs pour
// atteindre l'espace TOTP (10⁶) dans la fenêtre de 30 s. On verrouille
// donc PAR COMPTE ADMIN (clé 2fa:<adminId>), persisté dans
// `login_attempts` pour survivre aux redéploiements — même modèle que le
// verrou de connexion, même table (aucune migration supplémentaire).
const MFA_MAX_ATTEMPTS = 5;
const MFA_LOCKOUT_MS = 5 * 60 * 1000;

export const getMfaLockState = async (adminId) => {
  const state = await readLoginAttempt(`2fa:${adminId}`);
  return { count: state?.count || 0, lockedUntil: state?.lockedUntil || null };
};

export const recordMfaFailure = async (adminId) => {
  const key = `2fa:${adminId}`;
  const current = await readLoginAttempt(key);
  const newCount = (current?.count || 0) + 1;
  const next = newCount >= MFA_MAX_ATTEMPTS
    ? { count: 0, lockedUntil: Date.now() + MFA_LOCKOUT_MS }
    : { count: newCount, lockedUntil: null };
  loginAttempts.set(key, next);
  writeLoginAttempt(key, next);
  return next;
};

export const clearMfaFailures = (adminId) => clearLoginAttempt(`2fa:${adminId}`);

/** Purge les lignes expirees : un verrou qui ne rend plus n'a plus de sens a etre conserve. */
export const purgeStaleLoginAttempts = async () => {
  const now = Date.now();
  for (const [key, attempt] of loginAttempts) {
    if (attempt.lockedUntil && attempt.lockedUntil <= now) loginAttempts.delete(key);
  }
  // `sbFire` attend une fonction renvoyant une PROMESSE. Renvoyer le builder
  // PostgREST (.then mais pas .catch dans @supabase/postgrest-js 2.x) faisait
  // echouer `fn().catch` — exception non rattrapee dans le setInterval, donc
  // process.exit(1) via le gestionnaire uncaughtException, toutes les 5 min.
  if (!supabase) return;
  await supabase
    .from('login_attempts')
    .delete()
    .lt('updated_at', new Date(now - 24 * 60 * 60 * 1000).toISOString());
};
