/**
 * server/persistence-users.mjs - Comptes, index d'identite et OCC app_users.
 * Les Maps et la revision ont ici leur unique proprietaire, sans import de facade.
 */
import crypto from 'node:crypto';
import { Mutex } from 'async-mutex';
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { OCC_CONFLIT, OCC_ECHEC, OCC_OK } from './persistence-occ.mjs';
import { sbDelete, sbDeleteMulti, sbDeleteStrict, sbSelect, sbUpsert } from './persistence-supabase.mjs';
import { getNow, makeError, roundAmount } from './utils.mjs';
import {
  DEFAULT_LEVEL_CODM,
  DEFAULT_TRUST_SCORE,
  normalizeEmailKey,
  normalizeGameIdKey,
  normalizePhoneKey,
  normalizePseudoKey,
  normalizeWalletSnapshot,
  numberOr,
  sanitizePublicUserPayload,
  sanitizeUserPayload,
} from './persistence-normalizers.mjs';
import {
  assertStrongPassword,
  deleteActivationForEmail,
  deletePasswordResetForUser,
  hashPassword,
  memoryPasswordHashes,
  storePasswordHash,
} from './persistence-auth-flows.mjs';
import { deleteRealtimeSessionsForUser, revokeAuthSessionsForUser } from './persistence-sessions.mjs';
import { deletePushSubscriptionsForUser } from './persistence-push.mjs';
import { deleteSocialDataForUser } from './persistence-social.mjs';
import { deleteNotificationsForUser } from './persistence-notifications.mjs';
import { anonymizeChatMessagesForUser } from './persistence-chat.mjs';
import { clearLoginAttempt } from './persistence-login-attempts.mjs';
import { defaultWallet, getWalletSnapshot } from './persistence-wallet.mjs';
import { getPhoneCountryMismatch, isAnySupportedPhone, phoneFormatErrorAll } from './payout-countries.mjs';
import { withUserMutex } from './mutex.mjs';

const log = createLogger('persistence');

const memoryUsers = new Map();
const MAX_USERS = 100000;
const pseudoKeys = new Map(); // userId → normalized pseudo (avoids re-normalizing on search)
const gameIdKeys = new Map(); // normalized gameId → userId (unicité UID CODM)
const memoryAdminIds = new Set();     // fast admin lookup (avoids a full user scan)

const defaultStats = {
  wins: 0, losses: 0, draws: 0, totalMatches: 0, totalEarnings: 0,
  winRate: 0, tournamentsWon: 0, tournamentsPlayed: 0, elo: 1200,
};

const defaultProgression = { level: 'BEGINNER', xp: 0, nextLevelXp: 1000 };

/**
 * Hash a password using scrypt with a random 16-byte salt.
 * @param {string} password - Plaintext password
 * @returns {Promise<string>} Hash string in "salt:digest" hex format
 */
export const isEmailAvailable = (email, userId) => {
  const key = normalizeEmailKey(String(email || ''));
  if (!key) return false;
  const owner = memoryPasswordHashes.get(key)?.[0];
  return !owner || owner === userId;
};

const OCC_MAX_TENTATIVES = 4;

/**
 * La colonne `revision` existe-t-elle en base ?
 *
 * Sans détection, écrire une colonne absente fait échouer chaque mutation. Or
 * les mutations de portefeuille ne signalent leur échec qu'au client : le
 * problème se verrait comme des retraits qui refusent de partir, sans cause
 * visible.
 */
let revisionSupporte = null;
const occSupporte = async () => {
  if (revisionSupporte !== null) return revisionSupporte;
  if (!supabase) { revisionSupporte = false; return false; }
  try {
    const { error } = await supabase.from('app_users').select('id,revision').limit(1);
    revisionSupporte = !error;
  } catch {
    revisionSupporte = false;
  }
  if (!revisionSupporte) {
    log.warn(
      'Colonne app_users.revision absente : écritures non conditionnelles (fenêtre multi-instance ouverte)',
      { attendu: 'ALTER TABLE app_users ADD COLUMN revision BIGINT NOT NULL DEFAULT 0' }
    );
  }
  return revisionSupporte;
};

/** Test hook : force l etat de la sonde (`null` pour re-sonder). */
export const setOccSupportePourTest = (valeur) => { revisionSupporte = valeur; };

/**
 * La colonne `state_snapshots.revision` existe-t-elle en base ?
 * Même discipline que `occSupporte()` : absente -> écritures
 * inconditionnelles + avertissement + flag santé, jamais d'échec
 * systématique des mutations.
 */
export const forceUserCache = (userId, payload) => {
  if (!userId || !payload) return;
  memoryUsers.set(userId, payload);
};

/** Revision en base d'un utilisateur, ou `null` si la ligne n existe pas. */
const lireRevisionUser = async (userId) => {
  const { data, error } = await supabase
    .from('app_users')
    .select('id,revision')
    .eq('id', userId)
    .limit(1);
  if (error) return null;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  const n = Number(row.revision);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Ecriture conditionnelle : n'applique `patch` que si la revision est inchangee.
 *
 * Zéro ligne mise à jour = la condition n'était plus vraie. C'est le détecteur
 * de conflit, et il ne repose sur aucun code d'erreur à mapper — ce qui compte,
 * puisque PostgREST signale un conflit par un succes.
 */
const ecrireUserRowSiRevision = async (userId, revisionObservee, patch) => {
  const { data, error } = await supabase
    .from('app_users')
    .update({ ...patch, revision: revisionObservee + 1 })
    .eq('id', userId)
    .eq('revision', revisionObservee)
    .select('id');
  if (error) {
    log.error('Erreur de mise a jour conditionnelle de app_users', {
      userId, message: error.message, code: error.code,
    });
    return OCC_ECHEC;
  }
  return Array.isArray(data) && data.length === 0 ? OCC_CONFLIT : OCC_OK;
};

/**
 * Écriture d'un joueur — SEUL point d'entrée autorisé sur `app_users`.
 *
 * @param {string} userId
 * @param {object} patch colonnes a ecrire (`id` et `revision` sont geres ici)
 * @param {() => object} [recalculer] recompose `patch` a partir de l'etat
 *   frais quand un conflit survient. Sans lui, un rejeu ecrirait le MEME patch
 *   calcule sur une base perimee — c'est-a-dire l'ecrasement qu on cherche a
 *   empecher.
 * @param {{ creation?: boolean, revisionObservee?: number }} [opts] `creation: true`
 *   pour la seule creation de compte. PAR DEFAUT, une ligne absente est une
 *   SUPPRESSION en cours, pas une creation : voir le commentaire sur le repli.
 *   `revisionObservee` permet a l'appelant d'imposer la revision qu'il a
 *   lui-meme lue pour construire son patch — c'est ce qui garantit que la base
 *   du calcul et la condition de l'ecriture designent le meme instant.
 * @returns {Promise<'ok'|'conflit'|'echec'>}
 */
const ecrireUserRow = async (userId, patch, recalculer = null, { creation = false, revisionObservee: imposee = null } = {}) => {
  const occ = await occSupporte();

  if (!occ) {
    // Migration non appliquee : ecriture inconditionnelle, le comportement
    // d'avant. Refuser les mutations serait bien pire que la fenetre qu on
    // laisse ouverte.
    const ok = await sbUpsert('app_users', { ...patch, id: userId });
    return ok || !supabase ? OCC_OK : OCC_ECHEC;
  }

  const revisionObservee = imposee !== null ? imposee : await lireRevisionUser(userId);
  if (revisionObservee === null) {
    if (!creation) {
      // La LIGNE A DISPARU entre-temps : le compte a ete supprime.
      //
      // Un upsert l aurait RECREE. Or toutes les mutations de portefeuille
      // passent ici, y compris un retrait en cours : une suppression d admin
      // (un tricheur, par exemple) qui perdit la course contre une mutation
      // ressusciterait le compte — avec son solde — et le bannissement qui
      // venait d etre pose. Refuser est le seul comportement defendable : le
      // joueur et l admin sont prevenus, et rien n est reinvente.
      log.error('Écriture refusée : la ligne a disparu (suppression concurrente)', { userId });
      return OCC_ECHEC;
    }
    const ok = await sbUpsert('app_users', { ...patch, id: userId, revision: 0 });
    return ok ? OCC_OK : OCC_ECHEC;
  }

  let revisionCourante = revisionObservee;
  let aEcrire = patch;
  for (let tentative = 1; tentative <= OCC_MAX_TENTATIVES; tentative += 1) {
    const resultat = await ecrireUserRowSiRevision(userId, revisionCourante, aEcrire);
    if (resultat === OCC_OK) return OCC_OK;
    if (resultat !== OCC_CONFLIT || !recalculer) return resultat;

    log.warn('Conflit d écriture detecte, rejeu sur un état frais', { userId, tentative });
    const frais = await rechargerUserRow(userId);
    if (!frais) return OCC_CONFLIT;
    // On repart de ce que l'AUTRE instance vient d'ecrire, ET de sa revision :
    // rejouer le calcul dessus avec l'ancienne revision echouerait encore.
    revisionCourante = frais.revision;
    aEcrire = recalculer(frais.payload);
  }
  return OCC_CONFLIT;
};

/**
 * Relit une ligne `app_users` (revision + payload).
 * @returns {Promise<{revision: number, payload: object}|null>}
 */
const rechargerUserRow = async (userId) => {
  const { data, error } = await supabase
    .from('app_users')
    .select('revision,payload')
    .eq('id', userId)
    .limit(1);
  if (error) {
    log.error('Erreur de rechargement de app_users', { userId, message: error.message });
    return null;
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || !row.payload) return null;
  const n = Number(row.revision);
  return { revision: Number.isFinite(n) ? n : 0, payload: row.payload };
};

/**
 * Lecture paginee des signalements pour la moderation.
 *
 * Volontairement DISTINTE de `sbSelect` : ici, une erreur de base doit
 * remonter. `sbSelect` renvoie `[]` en cas d echec, ce qui est correct pour
 * une liste de commodite mais inacceptable ici : une liste de signalements
 * vide et une table injoignable sont INDISTINGUABLES. L'admin conclurait
 * « personne ne signale rien » alors que la table est peut-etre tombee — et
 * il arreterait de moderer. C'est le meme raisonnement que l ecriture du
 * signalement, qui repond 503 au lieu de « Signalement envoye ».
 *
 * Les colonnes (`status`, `target_id`, `reporter_id`, `reason`) sont
 * renseignees a l ecriture precisement pour que les index de
 * `supabase/schema.sql` servent. Le filtre porte sur ces colonnes, pas sur
 * `payload`, dont l extraction JSONB n utilise aucun index.
 *
 * @param {{ status?: string, targetId?: string, limit?: number, offset?: number }} opts
 * @returns {Promise<{ ok: boolean, reports: Array<object>, total: number, degraded?: boolean }>}
 */
// ─── Users ──────────────────────────────────────────────────────────────────
/**
 * Build a normalized user payload from raw input, applying defaults and sanitization.
 * @param {object} input - Raw user fields (pseudo, email, phone, gameId, etc.)
 * @param {string} role - User role, defaults to 'player'
 * @returns {object} Normalized user payload with wallet, stats, and progression defaults
 */
export const buildUserPayload = (input, role = 'player') => {
  const now = getNow();
  const streamerMode = Boolean(input.streamerMode);
  const wallet = normalizeWalletSnapshot(
    input.wallet || { ...defaultWallet, cashBalance: input.walletBalance || 0 }
  );

  return {
    id: input.id, role,
    pseudo: input.pseudo.trim(), email: input.email.trim(),
    phone: input.phone.trim(), gameId: input.gameId.trim(),
    isActive: input.isActive !== false,
    controllerType: input.controllerType || 'touch',
    device: input.device || 'phone',
    levelCODM: numberOr(input.levelCODM, DEFAULT_LEVEL_CODM),
    rankMJ: input.rankMJ || 'Bronze', rankBR: input.rankBR || 'Bronze',
    country: input.country || 'Benin',
    streamerPseudo: streamerMode ? input.streamerPseudo?.trim() || '' : '',
    streamerMode, wallet,
    walletBalance: roundAmount(wallet.cashBalance + wallet.bonusBalance),
    trustScore: numberOr(input.trustScore, DEFAULT_TRUST_SCORE),
    stats: input.stats || { ...defaultStats },
    progression: input.progression || { ...defaultProgression },
    achievements: input.achievements || [],
    bio: input.bio || '', dateJoined: input.dateJoined || now,
    avatar: input.avatar, isOnline: false, lastSeen: now,
  };
};

const registrationMutex = new Mutex();

/** Exécute fn sous le mutex global d'unicité (inscription + PATCH profil). */
export const withRegistrationMutex = (fn) => registrationMutex.runExclusive(fn);

const ensureUniqueRegistration = ({ pseudo, email, phone, gameId }) => {
  const pk = normalizePseudoKey(pseudo);
  const ek = normalizeEmailKey(email);
  const phk = normalizePhoneKey(phone);
  const gk = normalizeGameIdKey(gameId);

  // O(1) lookups via password hash index (keys are normalized identifiers)
  if (memoryPasswordHashes.has(pk)) throw makeError('DUPLICATE_PSEUDO', 'Ce pseudo CODM est déjà utilisé sur ZOYD.');
  if (memoryPasswordHashes.has(ek)) throw makeError('DUPLICATE_EMAIL', 'Cet email est déjà rattaché à un compte ZOYD.');
  if (memoryPasswordHashes.has(phk)) throw makeError('DUPLICATE_PHONE', 'Ce numéro est déjà rattaché à un compte ZOYD.');

  // gameId check via O(1) index
  if (gameIdKeys.has(gk)) throw makeError('DUPLICATE_GAME_ID', 'Cet UID CODM est déjà vérifié sur la plateforme.');
};

/**
 * Check that a profile update (pseudo/email/phone) doesn't collide with ANOTHER user.
 * Used by PATCH /api/auth/me which bypasses insertUser's ensureUniqueRegistration.
 * @param {string} userId - ID of the user being updated (own keys are allowed)
 * @param {Object} fields - May contain pseudo, email, phone (raw strings)
 */
export const checkProfileUniqueness = (userId, { pseudo, email, phone } = {}) => {
  const ownedByOther = (key) => {
    const entry = memoryPasswordHashes.get(key);
    return entry && entry[0] !== userId;
  };
  if (typeof pseudo === 'string' && pseudo.trim() && ownedByOther(normalizePseudoKey(pseudo))) {
    throw makeError('DUPLICATE_PSEUDO', 'Ce pseudo est déjà utilisé sur ZOYD.');
  }
  if (typeof email === 'string' && email.trim() && ownedByOther(normalizeEmailKey(email))) {
    throw makeError('DUPLICATE_EMAIL', 'Cet email est déjà rattaché à un compte ZOYD.');
  }
  if (typeof phone === 'string' && phone.trim() && ownedByOther(normalizePhoneKey(phone))) {
    throw makeError('DUPLICATE_PHONE', 'Ce numéro est déjà rattaché à un compte ZOYD.');
  }
};

const insertUser = async ({ password, role = 'player', ...input }) => {
  if (!input.pseudo?.trim() || !input.email?.trim() || !input.phone?.trim() || !input.gameId?.trim()) {
    throw makeError('INVALID_REGISTRATION', 'Informations joueur incomplètes.');
  }
  // Le telephone doit etre un numero que ZOYD pourra PAYER un jour.
  // Avant, seule la non-vacuite etait verifiee : `+2290165240654` (dix
  // chiffres apres l'indicatif, au lieu de huit) etait stocke, et l'echec
  // n'apparaittait qu'au moment du retrait. Le front ne protegeait rien :
  // l'API est la frontiere de confiance, pas le formulaire.
  if (!isAnySupportedPhone(input.phone)) {
    throw makeError('INVALID_PHONE', phoneFormatErrorAll());
  }
  const phoneCountryMismatch = getPhoneCountryMismatch(input.phone, input.country);
  if (phoneCountryMismatch) {
    throw makeError('PHONE_COUNTRY_MISMATCH', phoneCountryMismatch.message);
  }
  assertStrongPassword(password);
  // Conformité : 18+ et CGU obligatoires (sauf compte admin système).
  if (role !== 'admin' && (input.acceptAdult !== true || input.acceptTerms !== true)) {
    throw makeError('LEGAL_NOT_ACCEPTED', 'Confirme avoir 18 ans ou plus et accepter les Conditions pour créer un compte.');
  }

  const release = await registrationMutex.acquire();
  try {
    ensureUniqueRegistration(input);

    // Cap anti-OOM : on refuse au lieu d'évincer (évincer supprimait un compte
    // de la RAM avec ses fonds, ressuscité ensuite depuis Supabase).
    if (memoryUsers.size >= MAX_USERS) {
      throw makeError('SERVER_BUSY', 'Trop de comptes en mémoire, réessaie plus tard.');
    }

    const id = input.id || crypto.randomUUID();
    const createdAt = input.dateJoined || getNow();
    const payload = buildUserPayload({ ...input, id, dateJoined: createdAt, isActive: true }, role);
    if (role !== 'admin') {
      // A-5 (audit-5) : la date d'acceptation legale est posee par le SERVEUR.
      // L'ancien code recopiait `input.acceptedAt` (whitelist register) : la
      // trace 18+/CGU etait datee par le client, sans validation ni bornage.
      // Le seul moment probant est celui de l'ecriture, ici.
      payload.legal = {
        version: '2026-09-21',
        adultAt: createdAt,
        termsAt: createdAt,
      };
    }
    const passwordHash = await hashPassword(password);

    // Write to memory
    memoryUsers.set(id, payload);
    pseudoKeys.set(id, normalizePseudoKey(payload.pseudo || ''));
    if (payload.gameId) gameIdKeys.set(normalizeGameIdKey(payload.gameId), id);
    if (role === 'admin') memoryAdminIds.add(id);
    storePasswordHash(id, passwordHash, payload.pseudo, payload.email, payload.phone);

    // Write to Supabase — CRITIQUE : ignorer l'échec renvoyait 201 alors que
    // le compte n'existait qu'en RAM, donc le joueur ne pouvait plus se
    // reconnecter après le redémarrage de Render.
const persisted = await ecrireUserRow(id, {
      pseudo_key: normalizePseudoKey(payload.pseudo),
      email_key: normalizeEmailKey(payload.email), phone_key: normalizePhoneKey(payload.phone),
      game_id_key: normalizeGameIdKey(payload.gameId), role,
      password_hash: passwordHash, payload,
      created_at: createdAt, updated_at: createdAt,
    }, null, { creation: true });
    if (supabase && persisted !== OCC_OK) {
      memoryUsers.delete(id);
      pseudoKeys.delete(id);
      if (payload.gameId) gameIdKeys.delete(normalizeGameIdKey(payload.gameId));
      memoryAdminIds.delete(id);
      memoryPasswordHashes.delete(id);
      memoryPasswordHashes.delete(normalizePseudoKey(payload.pseudo));
      if (payload.email) memoryPasswordHashes.delete(normalizeEmailKey(payload.email));
      if (payload.phone) memoryPasswordHashes.delete(normalizePhoneKey(payload.phone));
      throw makeError('SERVER_BUSY', "Inscription impossible pour le moment, reessaie.");
    }

  return sanitizeUserPayload(payload);
  } finally {
    release();
  }
};

/**
 * Get a sanitized user from in-memory cache by ID.
 * @param {string} userId - User UUID
 * @returns {object|null} Sanitized user payload or null if not found
 */
export const getUserById = (userId) => {
  if (!userId) return null;
  const user = memoryUsers.get(userId);
  return user ? sanitizeUserPayload(user) : null;
};

/**
 * Lookup EXACT par pseudo (comparaison normalisée).
 *
 * `findUsersByPseudo` fait du flou (`key.includes(q)`) : sur une inscription
 * en équipe (argent réel), "Ghost" aurait pu matché "GhostMaster" et inscrit
 * le mauvais joueur dans le bracket. Ici pas de correspondance partielle.
 * @param {string} pseudo - Pseudo exact saisi par le capitaine
 * @returns {object|null} User payload or null if no exact match
 */
export const getUserByExactPseudo = (pseudo) => {
  const key = normalizePseudoKey(pseudo || '');
  if (!key) return null;
  for (const [userId, user] of memoryUsers) {
    const userKey = pseudoKeys.get(userId) || normalizePseudoKey(user.pseudo || '');
    if (userKey === key) return sanitizeUserPayload(user);
  }
  return null;
};

/**
 * Get a public user profile (no wallet, email, or phone) from memory.
 * @param {string} userId - User UUID
 * @returns {object|null} Public user payload or null if not found
 */
export const getPublicUserById = (userId) => {
  if (!userId) return null;
  const user = memoryUsers.get(userId);
  return user ? sanitizePublicUserPayload(user) : null;
};

// Le social possede ses registres, pas ceux des utilisateurs : on lui fournit
// les deux lectures historiques une seule fois, sans cycle par la facade.

/**
 * Verify a user's password without exposing the hash.
 * @param {string} userId
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export const findUsersByPseudo = (query, limit = 20) => {
  const q = normalizePseudoKey(query);
  if (!q) return [];
  const results = [];
  for (const [userId, user] of memoryUsers) {
    const key = pseudoKeys.get(userId) || normalizePseudoKey(user.pseudo || '');
    if (key.includes(q)) {
      results.push(sanitizePublicUserPayload(user));
      if (results.length >= limit) break;
    }
  }
  return results;
};

export const getAdminIds = () => {
  return [...memoryAdminIds];
};

/**
 * Update a user account using an async updater function, protected by user-level mutex.
 * Persists changes to both memory and Supabase.
 * @param {string} userId - User UUID
 * @param {Function} updater - Async function that receives current user and returns modified user
 * @returns {Promise<object>} Updated sanitized user payload
 */
/**
 * Resynchronise les index d identite avec le payload RETENU.
 *
 * Ces index sont la contrepartie MEMOIRE de trois tables :
 *   - `pseudoKeys` / `gameIdKeys` : trouver un joueur par son pseudo ;
 *   - `memoryAdminIds` : reconnaitre un administrateur ;
 *   - `memoryPasswordHashes` : trouver le hash pour se connecter.
 *
 * PIEGE : ils doivent suivre le payload RETENU, y compris apres un rejeu OCC.
 *   Le rejeu peut ADOPTER une identite differente : si l autre instance a
 *   retrograde le role (ou change le pseudo) entre notre lecture et notre
 *   ecriture, le payload rejete porte la nouvelle identite - mais les index
 *   restaient sur l ancienne. Un admin retrograde gardait donc ses droits
 *   en memoire jusqu a la prochaine ecriture de ce compte, et un joueur
 *   change de pseudo n etait plus trouvable.
 *
 * @param {string} userId
 * @param {object} precedent - payload avant la mutation
 * @param {object} suivant - payload retenu
 * @param {string} passwordHash - hash conserve (vide si inconnu)
 */
const resynchroniserIndexesIdentite = (userId, precedent, suivant, passwordHash = '') => {
  const ancienPseudoKey = normalizePseudoKey(precedent?.pseudo || '');
  const ancienEmailKey = normalizeEmailKey(precedent?.email || '');
  const ancienPhoneKey = normalizePhoneKey(precedent?.phone || '');
  const nouveauPseudoKey = normalizePseudoKey(suivant?.pseudo || '');
  const nouveauEmailKey = normalizeEmailKey(suivant?.email || '');
  const nouveauPhoneKey = normalizePhoneKey(suivant?.phone || '');
  // Les ANCIENNES cles d index de hash ne servent plus.
  if (ancienPseudoKey !== nouveauPseudoKey) memoryPasswordHashes.delete(ancienPseudoKey);
  if (ancienEmailKey !== nouveauEmailKey) memoryPasswordHashes.delete(ancienEmailKey);
  if (ancienPhoneKey !== nouveauPhoneKey) memoryPasswordHashes.delete(ancienPhoneKey);
  // Index courants.
  pseudoKeys.set(userId, nouveauPseudoKey);
  const ancienGameIdKey = normalizeGameIdKey(precedent?.gameId || '');
  const nouveauGameIdKey = normalizeGameIdKey(suivant?.gameId || '');
  if (ancienGameIdKey) gameIdKeys.delete(ancienGameIdKey);
  if (nouveauGameIdKey) gameIdKeys.set(nouveauGameIdKey, userId);
  if (suivant?.role === 'admin') memoryAdminIds.add(userId);
  else memoryAdminIds.delete(userId);
  if (passwordHash) {
    storePasswordHash(userId, passwordHash, suivant?.pseudo, suivant?.email, suivant?.phone);
  }
};

export const updateUserAccount = async (userId, updater) => {
  return await withUserMutex(userId, async () => {
    if (!memoryUsers.has(userId)) throw makeError('USER_NOT_FOUND', 'Compte joueur introuvable.');

    // ─── Base de calcul : l'INSTANT RELU EN BASE, pas la copie locale ────────
    //
    // L'OCC compare une revision lue avant l'ecriture. Il ferme donc la
    // FENETRE — deux ecritures qui se chevauchent. Il ne fermait pas la
    // PERIMPTION : si l'instance A ecrit, puis l'instance B demarre, B lit une
    // revision a jour et calcule pourtant depuis SA copie memoire, anterieure a
    // A. Aucune conflict n'est detectable — il n'y en a pas — et le CAS passe.
    //
    // Concretement sur de l'argent : `trackWithdrawalKey` n'ecrit qu'en
    // memoire. Si B ecrase le payload de A, la cle d'idempotence ET le debit
    // de A disparaissent. Un rejeu du meme retrait passe alors le controle et
    // declenche un SECOND versement.
    //
    // On relit donc le payload, et on l'adopte s'il a bouge. La revision
    // obtenue au meme instant sert de condition a l'ecriture : base et
    // condition designent le meme instant, sans fenetre entre les deux.
    const occActif = await occSupporte();
    let revisionObservee = null;
    if (occActif) {
      const frais = await rechargerUserRow(userId);
      if (!frais) {
        // Ligne absente : le compte a ete supprime. Refuser, comme toujours —
        // voir `ecrireUserRow`.
        throw makeError('SERVER_BUSY', 'Compte introuvable ou supprimé.');
      }
      revisionObservee = frais.revision;
      const empreinte = JSON.stringify(sanitizeUserPayload(frais.payload));
      const empreinteMemoire = JSON.stringify(sanitizeUserPayload(memoryUsers.get(userId)));
      if (empreinte !== empreinteMemoire) {
        log.warn('Base de calcul périmée, adoption du payload le plus recent', { userId });
        memoryUsers.set(userId, sanitizeUserPayload(frais.payload));
      }
    }

    const current = memoryUsers.get(userId);
    if (!current) throw makeError('USER_NOT_FOUND', 'Compte joueur introuvable.');

    let next = sanitizeUserPayload(updater(structuredClone(sanitizeUserPayload(current))));
    memoryUsers.set(userId, next);
    // Le hash est lu AVANT le nettoyage des anciennes cles : il est indexe
    // par userId, mais le lire apres reste fragile.
    const passwordHash = memoryPasswordHashes.get(userId)?.[1] || '';
    // Reindexe les identifiants (pseudo, gameId, role admin, hash) : sans
    // ca, un joueur qui change son pseudo/telephone ne pouvait plus se
    // connecter (authenticateUserAccount ne trouvait plus la cle) jusqu au
    // redemarrage serveur.
    resynchroniserIndexesIdentite(userId, current, next, passwordHash);

    // Réindexe les NOUVEAUX identifiants : sans ça, un joueur qui change son
    // pseudo/téléphone ne pouvait plus se connecter (authenticateUserAccount ne
    // trouvait plus la clé) jusqu'au redémarrage serveur.
    if (passwordHash) {
      storePasswordHash(userId, passwordHash, next.pseudo, next.email, next.phone);
    }

    // Écriture CRITIQUE (solde / profil) : on n'avale pas l'échec. Sinon le
    // client reçoit 200, la mutation ne survit pas au redémarrage, et une
    // transaction FedaPay déjà « claimée » en mémoire peut créditer 2×.
    //
    // Conditionnelle, et rejouee sur l'etat frais si une autre instance a ecrit
    // entre-temps : `recalculer` reapplique le MEME updater au payload que
    // l'autre instance vient de poser. Rejouer l'ancien patch ecrirait
    // exactement ce qu'on cherche a empecher.
    // P2 C1 (audit-3) : le patch ne porte PLUS `password_hash` — la colonne
    // appartient a updatePasswordHash seul. Avant, la ligne portait le hash
    // lu en memoire locale AVANT l'ecriture : en conflit OCC, la ligne
    // initiale ET le rejeu reecrivaient ce hash perime et ressuscitaient le
    // mot de passe que l'autre instance venait de remplacer (effet differe au
    // rechargement). Une colonne absente du patch n'est pas touchee par
    // l'UPDATE PostgREST.
    const ligne = () => ({
      pseudo_key: normalizePseudoKey(next.pseudo),
      email_key: normalizeEmailKey(next.email), phone_key: normalizePhoneKey(next.phone),
      game_id_key: normalizeGameIdKey(next.gameId), role: next.role,
      payload: next,
      created_at: current.dateJoined, updated_at: getNow(),
    });
    const persisted = await ecrireUserRow(userId, ligne(), (frais) => {
      const rafraichi = sanitizeUserPayload(updater(structuredClone(sanitizeUserPayload(frais))));
      next = rafraichi;
      memoryUsers.set(userId, rafraichi);
      // PIEGE : le rejeu peut avoir ADOPTE une identite differente (l autre
      // instance a retrograde le role, ou change le pseudo, entre notre
      // lecture et notre ecriture). Les index doivent suivre le payload
      // RETENU, sinon un admin retrograde gardait ses droits en memoire.
      resynchroniserIndexesIdentite(userId, current, rafraichi, passwordHash);
      return {
        pseudo_key: normalizePseudoKey(rafraichi.pseudo),
        email_key: normalizeEmailKey(rafraichi.email),
        phone_key: normalizePhoneKey(rafraichi.phone),
        game_id_key: normalizeGameIdKey(rafraichi.gameId),
        role: rafraichi.role,
        payload: rafraichi,
        created_at: rafraichi.dateJoined, updated_at: getNow(),
        };
      }, { revisionObservee });

    if (supabase && persisted !== OCC_OK) {
      // On remet l'état mémoire d'avant : le client doit pouvoir rejouer.
      memoryUsers.set(userId, current);
      // Les index reviennent a l etat d avant : sens inverse du rejeu.
      resynchroniserIndexesIdentite(userId, next, current, passwordHash);
      throw makeError('SERVER_BUSY', 'Sauvegarde du profil impossible, réessaie dans un instant.');
    }

    return next;
  });
};



/**
 * SERMENT D'INTEGRITE (covenant) — version du texte scelle.
 *
 * La meme chaine vit cote client (`src/app/lib/authApi.ts`). Changer ce
 * texte et veut dire versionner : on met cette chaine a jour aux DEUX
 * endroits en meme temps, sinon un client fraichement inscrit croirait
 * avoir signe une version differente du serment que celle en base.
 *
 * La date d'acceptation est posee par le SERVEUR (getNow) — meme regle
 * que `legal.adultAt/termsAt` : la trace n'est probante que si le client
 * ne peut pas la datver lui-meme.
 */
export const COVENANT_VERSION = '2026-11-04';

/**
 * Scelle le serment d'integrite d'un compte : `user.covenant = { acceptedAt,
 * version }`, date par le serveur, une FOIS par compte (idempotent).
 *
 * Les reponses oui/non des fenetres du serment ne sont PAS stockees : c'est
 * un engagement affiche, pas un interrogatoire — aucune trace nominative
 * d'aveu. Seul le signalement F7 (pseudo suspect, optionnel) cree une
 * entree, ecrite par la route (auth.mjs), pas ici.
 *
 * Deja scelle → `{ already: true }` sans re-ecrire : rejouer le POST ne
 * repousse pas la date, sinon « un compte, une fois » est faux.
 */
export const applyCovenantAccepted = async (userId, version = COVENANT_VERSION) => {
  const existant = getUserById(userId);
  if (!existant) throw makeError('USER_NOT_FOUND', 'Compte joueur introuvable.');
  if (existant.covenant?.acceptedAt) {
    return { user: existant, already: true };
  }
  const user = await updateUserAccount(userId, (courant) => ({
    ...courant,
    covenant: { acceptedAt: getNow(), version: String(version || COVENANT_VERSION) },
  }));
  return { user, already: false };
};

/**
 * Get a user's wallet state, returning defaults if not found.
 * @param {string} userId - User UUID
 * @returns {object} Wallet snapshot with cashBalance, bonusBalance, etc.
 */
export const createUserAccount = async (payload) => await insertUser(payload);

/**
 * Authenticate a user by pseudo, email, or phone + password.
 * @param {object} params - { identifier: string, password: string }
 * @returns {Promise<object>} Sanitized user payload on success
 * @throws {Error} INVALID_CREDENTIALS if identifier or password is wrong
 */
export const deleteUserAccount = async (userId) => withUserMutex(userId, async () => {
  const user = memoryUsers.get(userId);
  if (!user) throw makeError('USER_NOT_FOUND', 'Compte introuvable.');
  if (user.role === 'admin' || memoryAdminIds.has(userId)) {
    throw makeError('FORBIDDEN', 'Le compte admin ne peut pas être supprimé.');
  }
  // Fonds engagés (passes bloquées) : supprimer le compte ferait disparaître
  // la mise alors que le règlement la redistribue aux adversaires = ZC créés.
  // Le joueur doit d'abord finir/annuler ses matchs.
  const lockedEntries = user.wallet?.lockedEntries || {};
  const lockedTotal = roundAmount(Object.values(lockedEntries).reduce((sum, r) => sum + (Number(r?.amount) || 0), 0));
  if (lockedTotal > 0) {
    throw makeError(
      'ACTIVE_WAGER',
      'Tu as des matchs en cours. Termine ou annule tes matchs avant de supprimer ton compte.'
    );
  }
  // Retraits FedaPay dont le statut est inconnu (`pending_review`) : le
  // payout PEUT être parti. Supprimer le compte ici laisserait l'argent
  // dans la nature sans chemin de remboursement ni réconciliation.
  // Attendre que la file `payoutsEnAttente` soit purgée par le cron.
  const wallet = user.wallet || {};
  const payoutFile = Array.isArray(wallet.payoutsEnAttente) ? wallet.payoutsEnAttente : [];
  const hasPendingReview = Array.isArray(wallet.transactions)
    && wallet.transactions.some((tx) => (
      tx?.metadata?.payoutStatus === 'pending_review'
      || tx?.payoutStatus === 'pending_review'
      || tx?.status === 'pending_review'
    ));
  if (payoutFile.length > 0 || hasPendingReview) {
    throw makeError(
      'PAYOUT_PENDING_REVIEW',
      'Un retrait est en cours de vérification auprès du prestataire. Attends sa résolution avant de supprimer ton compte.'
    );
  }
  const forfeitedCash = roundAmount(getWalletSnapshot(userId)?.cashBalance || 0);

  // ── Supabase d'ABORD ──
  // L'inverse (mémoire purgée puis base best-effort) laissait le compte
  // ressusciter au prochain démarrage, solde compris. Et une suppression
  // échouée doit être signalée, pas avalée en silence.
  const deleted = await sbDeleteStrict('app_users', { id: userId });
  if (!deleted) {
    throw makeError('DELETE_FAILED', 'Suppression impossible pour le moment. Réessaie dans un instant.');
  }

  // ── Memory cleanup ──
  memoryUsers.delete(userId);
  pseudoKeys.delete(userId);
  if (user.gameId) gameIdKeys.delete(normalizeGameIdKey(user.gameId));
  memoryPasswordHashes.delete(userId);
  if (user.pseudo) memoryPasswordHashes.delete(normalizePseudoKey(user.pseudo));
  if (user.email) memoryPasswordHashes.delete(normalizeEmailKey(user.email));
  if (user.phone) memoryPasswordHashes.delete(normalizePhoneKey(user.phone));
  if (user.email) deleteActivationForEmail(normalizeEmailKey(user.email));
  deletePasswordResetForUser(userId);
  // Verrouillage de connexion : sinon un compte supprime laisse ses lignes de
  // tentatives en base, et son identifiant pourrirait dans `login_attempts`.
  for (const candidate of [user.pseudo, user.email, user.phone]) {
    if (candidate) clearLoginAttempt(normalizePseudoKey(candidate) || normalizeEmailKey(candidate) || normalizePhoneKey(candidate));
  }
  revokeAuthSessionsForUser(userId);
  deleteRealtimeSessionsForUser(userId);
  deletePushSubscriptionsForUser(userId);
  deleteSocialDataForUser(userId);
  deleteNotificationsForUser(userId);
  // Anonymize own chat messages (persisted below, best effort).
  const anonymizedRows = anonymizeChatMessagesForUser(userId);

  // ── Supabase cleanup ──
  await sbDelete('auth_sessions', { user_id: userId });
  await sbDelete('realtime_sessions', { user_id: userId });
  const subs = await sbSelect('push_subscriptions', { user_id: userId }, 'endpoint');
  await sbDeleteMulti('push_subscriptions', 'endpoint', subs.map((s) => s.endpoint));
  await sbDelete('friend_requests', { sender_id: userId });
  await sbDelete('friend_requests', { target_id: userId });
  await sbDelete('friendships', { user_id_1: userId });
  await sbDelete('friendships', { user_id_2: userId });
  await sbDelete('user_blocks', { blocker_id: userId });
  await sbDelete('user_blocks', { blocked_id: userId });
  await sbDelete('user_notifications', { user_id: userId });
  await sbDelete('chat_reads', { user_id: userId });
  // Droit à l'effacement : l'anonymisation ne doit PAS être best-effort. En
  // sbFire, un échec laissait le pseudo du joueur supprimé DÉFINITIVEMENT en
  // base, sans trace. On la fait stricte (échec => le compte est déjà supprimé
  // en base, on le signale plutôt que de mentir).
  for (let i = 0; i < anonymizedRows.length; i += 100) {
    const batch = anonymizedRows.slice(i, i + 100);
    const ok = await sbUpsert('chat_messages', batch);
    if (supabase && !ok) {
      log.error('Échec de l\'anonymisation du chat', { userId, batch: i });
    }
  }

  log.info('Compte supprimé', { userId, forfeitedCash });
  return { userId, forfeitedCash };
});

export const activateUserAccount = async (userId) => {
  return withUserMutex(userId, async () => {
    const user = memoryUsers.get(userId);
    if (!user) throw new Error('Utilisateur introuvable.');

    const activatedAt = getNow();
    user.isActive = true;
    user.activatedAt = activatedAt;

// Update in Supabase
        //
        // Activation est MONOTONE : elle ne fait que passer `isActive` a vrai.
        // Rejouer cette intention sur un etat frais ne peut donc pas ecraser un
        // travail utile - au pire elle ne change rien. C'est ce qui distingue ce
        // chemin du changement d'email, dont l'intention n'etait valide que sur
        // un compte encore inactif.
        const ecritMaintenance = await ecrireUserRow(userId, {
          payload: user,
          updated_at: getNow(),
        }, (frais) => ({
          payload: {
            ...frais,
            isActive: true,
            // Si l'autre instance a deja pose un horodatage, le sien fait foi :
            // l'ecraser effacerait la trace de qui a active le compte, et quand.
            activatedAt: frais?.activatedAt || activatedAt,
          },
          updated_at: getNow(),
        }));
        if (ecritMaintenance !== OCC_OK) {
          log.error('Activation non persistee (conflit ou échec)', {
            userId, resultat: ecritMaintenance,
          });
          // Meme raison que pour le mot de passe : l'utilisateur a clique sur son
          // lien. Rendre un succes alors que rien n'a ete ecrit le laisse devant
          // un compte inactif, sans explication.
          throw makeError('SERVER_BUSY', 'Activation non enregistrée. Réessaie dans un instant.');
        }

    return user;
  });
};



/** Acces interne a la collection, sans transferer son proprietaire. */
export const getUsers = () => memoryUsers;
export const getUserRevisionSupported = () => revisionSupporte;
export { defaultStats, ecrireUserRow, occSupporte };

/** Hydrate les comptes et tous leurs index depuis les lignes Supabase. */
export const hydrateUserCollections = (users) => {
  for (const row of users) {
    const payload = sanitizeUserPayload(row.payload);
    memoryUsers.set(row.id, payload);
    pseudoKeys.set(row.id, normalizePseudoKey(payload.pseudo || ''));
    if (payload.gameId) gameIdKeys.set(normalizeGameIdKey(payload.gameId), row.id);
    if (row.role === 'admin') memoryAdminIds.add(row.id);
    if (row.password_hash) {
      storePasswordHash(row.id, row.password_hash, row.payload?.pseudo, row.payload?.email, row.payload?.phone);
    }
  }
};

/** Vide les comptes et leurs index avant un rechargement complet. */
export const clearUserCollections = () => {
  memoryUsers.clear();
  pseudoKeys.clear();
  gameIdKeys.clear();
  memoryAdminIds.clear();
  memoryPasswordHashes.clear();
};
