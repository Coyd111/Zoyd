/**
 * server/persistence.mjs - SOURCE DE VERITE du serveur : cache memoire et
 * persistance durable (Supabase) des comptes, portefeuilles, sessions, canaux
 * de chat, collections d'etat, cles d'idempotence et sanctions.
 *
 * DEUX CHEMINS, A NE JAMAIS MELANGER :
 *   - LECTURE : synchrone, servie par les Maps en memoire. C'est ce que voit
 *     le code metier et les routes.
 *   - ECRITURE : asynchrone, via Supabase. C'est ce qui survit au
 *     redemarrage. Toute sortie d'argent passe par ici.
 *
 * INVARIANT : TOUTE ECRITURE D'ARGENT PASSE PAR CE FICHIER
 *   (`updateWalletSnapshot`). Aucun module ne peut ecrire un solde
 *   directement, et aucun autre module ne doit importer le client Supabase
 *   pour le faire.
 * INVARIANT : `ecrireUserRow` est le SEUL point d'entree autorise sur la
 *   table `app_users` : c'est lui qui fait avancer la colonne `revision`.
 *   Aucun autre appel direct a `sbUpsert` sur cette table ne doit exister
 *   (un test le verifie sur la source).
 * INVARIANT : l'OCC (optimistic concurrency control) est CONDITIONNEL : le
 *   patch n'est applique que si la revision observee est encore la revision
 *   courante. En cas de conflit, le calcul est REJOUE sur l'etat frais
 *   (`recalculer`), jamais sur l'etat perime - et au plus
 *   OCC_MAX_TENTATIVES fois.
 * INVARIANT : l'OCC ne ferme que la FENETRE de chevauchement, pas la
 *   PEREMPTION : `updateUserAccount` relit le payload en base avant de
 *   calculer, et adopte la version la plus recente.
 * INVARIANT : une ligne disparue entre la lecture et l'ecriture est une
 *   SUPPRESSION, pas une creation : l'ecriture est refusee. Un upsert
 *   ressusciterait le compte - avec son solde - et annulerait le
 *   bannissement pose.
 * INVARIANT : `replaceStateCollection` remplace une collection ENTIERE : les
 *   entites absentes de la liste sont supprimees en base. Une liste
 *   incomplete est une perte de donnees.
 * INVARIANT : l'ecriture d'etat est FAIL CLOSED : base indisponible ou etat
 *   non fiable => refus `SERVER_BUSY` et retour arriere de la memoire.
 * INVARIANT : les cles d'idempotence sont REHYDRATEES au demarrage
 *   (`hydrateWithdrawalKeys`, `hydrateWinningsKeys`) : sans elles, un retry
 *   apres redemarrage paie deux fois.
 * INVARIANT : l'argent n'est deplace que par une reservation atomique :
 *   `claimTransaction` AVANT le credit, `releaseTransaction` si le credit
 *   echoue.
 * INVARIANT : le mot de passe est hache en scrypt, et un compte absent est
 *   traite avec un hache factice : le temps de reponse ne doit pas reveler
 *   l'existence du compte.
 * PIEGE : les lectures viennent de la MEMOIRE : apres une ecriture externe
 *   (autre instance, correction SQL), le cache est perime jusqu'au prochain
 *   rechargement. C'est precisement ce que `updateUserAccount` corrige.
 * PIEGE : chaque Map a un plafond et une eviction : la memoire est bornee,
 *   mais les entrees les plus anciennes disparaissent sans trace.
 * PIEGE : `sbFire` est best-effort et NON await : il ne doit jamais servir a
 *   persister quelque chose qui doit survivre (les signalements utilisent
 *   `sbUpsert`, await).
 * PIEGE : quand l'ecriture echoue, `updateUserAccount` restaure l'etat
 *   memoire precedent et leve `SERVER_BUSY` : le client peut donc reessayer.
 * PIEGE : les fonctions `normalize*` COMPLENTENT les champs manquants : ce
 *   n'est pas une validation, et un champ absent n'y est pas un refus.
 * PIEGE : le role d'un compte est RELU a chaque resolution de session, jamais
 *   repris d'une session creee plus tot.
 */

// persistence.mjs — Supabase-primary with in-memory sync cache
// Replaces SQLite entirely. In-memory Maps serve synchronous reads,
// Supabase provides durable persistence. On startup, data loads from Supabase.

import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { roundAmount, getNow, makeError } from './utils.mjs';
// Feuille : l'identite d'instance est utilisee par la persistance ET par le
// bail de cron, sans cycle entre les deux.
import { INSTANCE_ID } from './instance-id.mjs';
import { getCronLeaseHealth } from './cron-lease.mjs';
// Etat de l historique durable des bails (table optionnelle : migration
// manuelle). Expose dans /api/health pour que l operateur verifie, sans
// connexion SQL, que la migration est effective.
import { getCronLeaseAuditHealth, getCronLeaseAuditPurgeHealth } from './cron-lease-audit.mjs';
// Module feuille : les regles pays/telephone doivent etre accessibles ici sans
// cycle d'import (payment-engine importe persistence).
import { getPhoneCountryMismatch, isAnySupportedPhone, phoneFormatErrorAll } from './payout-countries.mjs';
import { withUserMutex, withChannelMutex } from './mutex.mjs';
import { sumCommissionTransactions } from './commission-stats.mjs';
import { computeExpiry, isSanctionActive, severityForReason } from './moderation.mjs';
import { Mutex } from 'async-mutex';
import { encryptSecret, decryptSecret, isSecretCryptoConfigured } from './secret-crypto.mjs';

const log = createLogger('persistence');

// ─── In-memory caches ───────────────────────────────────────────────────────
const memoryUsers = new Map();
const MAX_USERS = 100000;
const pseudoKeys = new Map(); // userId → normalized pseudo (avoids re-normalizing on search)
const gameIdKeys = new Map(); // normalized gameId → userId (unicité UID CODM)
const memoryAuthSessions = new Map();
const MAX_AUTH_SESSIONS = 50000;
const memoryRealtimeSessions = new Map();
const MAX_REALTIME_SESSIONS = 50000;
const memoryPushSubscriptions = new Map();
const MAX_PUSH_SUBSCRIPTIONS = 50000;
const memoryChatChannels = new Map();
const MAX_CHAT_CHANNELS = 1000;
const memoryChatMessages = new Map(); // channelId -> message[]
const memoryChatReads = new Map();    // `${channelId}:${userId}` -> readAt
const MAX_CHAT_READS = 50000;
const memoryStateSnapshots = new Map(); // `${kind}:${entityId}` -> payload (kept for compat)
const memoryStateByKind = new Map();   // kind -> Map<entityId, payload> (O(1) lookups)
// Révisions OCC des snapshots (`state_snapshots.revision`), miroir de
// `app_users.revision` pour les collections d'état. Chargées au boot,
// incrémentées par `upsertStateEntity` en écriture conditionnelle.
const memoryStateRevisions = new Map(); // `${kind}:${entityId}` -> revision BIGINT
// Nombre d ENTITES EVIQUEES de la memoire, par kind.
//
// L eviction sort l entite de la MEMOIRE seulement : la ligne reste en
// base (une entite porte une cagnotte : la detruire serait une perte
// seche). Le compte memoire est donc naturellement INFERIEUR au compte
// base — et le controle d integrite, qui les comparait, concluait a une
// divergence PERMANENTE des que le plafond etait atteint. Le seul
// detecteur de divergence du projet etait alors SATURE, donc invisible.
//
// Ce compteur rend l ecart explicite : ce qui manque en memoire a ete
// evince, pas perdu.
const memoryStateEvictions = new Map(); // kind -> nombre d evictions
let stateRevisionSupported = null;
const MAX_STATE_PER_KIND = 10000;
const memoryAdminIds = new Set();     // fast admin lookup (avoids a full user scan)
const memoryFriendRequests = new Map();
const MAX_FRIEND_REQUESTS = 50000;
const memoryFriendships = new Set();   // `${uid1}:${uid2}`
const MAX_FRIENDSHIPS = 200000;
const memoryFriendshipsByUser = new Map(); // userId -> Set<friendId> (O(1) lookups)
const memoryUserBlocks = new Set();    // `${blocker}:${blocked}`
const MAX_USER_BLOCKS = 100000;
const memoryBlocksByUser = new Map();  // userId -> Set<blockedId> (O(1) lookups)
const memoryNotifications = new Map(); // id -> notification
const memoryUnreadByUser = new Map();  // userId -> Set<notificationId> (O(1) unread lookups)
const memoryProcessedTransactions = new Set();
const MAX_PROCESSED_TX = 10000;

// ─── Helpers ────────────────────────────────────────────────────────────────
export { roundAmount, makeError };

/**
 * Evict oldest entries from a Map if it exceeds the cap.
 * @param {Map} map
 * @param {number} cap
 */
const evictOldest = (map, cap) => {
  if (map.size <= cap) return;
  const toDelete = map.size - cap;
  let deleted = 0;
  for (const key of map.keys()) {
    if (deleted >= toDelete) break;
    map.delete(key);
    deleted++;
  }
};

/**
 * Sanitize user input to prevent XSS attacks
 * Removes HTML tags, javascript: protocols, and event handlers
 */
export const sanitizeText = (input) => {
  if (!input) return '';
  return String(input)
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<svg[\s\S]*?\/>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<iframe[\s\S]*?\/>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<object[\s\S]*?\/>/gi, '')
    .replace(/<embed[\s\S]*?\/?>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/javascript:/gi, '')
    .replace(/vbscript:/gi, '')
    .replace(/data:(?!image\/)/gi, '')
    .replace(/on\w+\s*=/gi, '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .trim()
    .slice(0, 5000);
};

/**
 * Normalize a pseudo for case-insensitive, whitespace-insensitive lookup.
 * @param {string} value - Raw pseudo string
 * @returns {string} Trimmed, lowercased pseudo
 */
export const normalizePseudoKey = (value) => value.trim().toLowerCase();
/**
 * Normalize an email for case-insensitive lookup.
 * @param {string} value - Raw email string
 * @returns {string} Trimmed, lowercased email
 */
export const normalizeEmailKey = (value) => value.trim().toLowerCase();
/**
 * Normalize a phone number by stripping all non-digit characters.
 * @param {string} value - Raw phone string
 * @returns {string} Digits-only phone key
 */
export const normalizePhoneKey = (value) => value.replace(/\D/g, '');
export const normalizeGameIdKey = (value) => String(value || '').trim().toLowerCase();
export const normalizeChatParticipants = (participants) =>
  [...new Set((Array.isArray(participants) ? participants : []).map((entry) => `${entry || ''}`.trim()).filter(Boolean))];

const defaultStats = {
  wins: 0, losses: 0, draws: 0, totalMatches: 0, totalEarnings: 0,
  winRate: 0, tournamentsWon: 0, tournamentsPlayed: 0, elo: 1200,
};

const defaultProgression = { level: 'BEGINNER', xp: 0, nextLevelXp: 1000 };

const defaultWallet = {
  cashBalance: 0, bonusBalance: 0, lockedBalance: 0, pendingWinnings: 0,
  lockedEntries: {}, transactions: [],
};

export const normalizeWalletSnapshot = (wallet) => ({
  cashBalance: roundAmount(wallet?.cashBalance ?? 0),
  bonusBalance: roundAmount(wallet?.bonusBalance ?? 0),
  lockedBalance: roundAmount(wallet?.lockedBalance ?? 0),
  pendingWinnings: roundAmount(wallet?.pendingWinnings ?? 0),
  lockedEntries: wallet?.lockedEntries && typeof wallet.lockedEntries === 'object' ? wallet.lockedEntries : {},
  transactions: Array.isArray(wallet?.transactions) ? wallet.transactions : [],
  // Cles d'idempotence des gains, TENUES A PART des transactions.
  //
  // L'historique est plafonne a 200 entrees : une cle qui y logeait disparaissait
  // chez un joueur actif, et la garde d'idempotence devenait inopérante. Ce
  // tableau n'est pas plafonne de la meme facon et n'est pas borne par
  // l'activite du joueur : un gain par competition et par type.
  //
  // Il vit DANS le portefeuille, donc dans le payload du compte en base : il
  // survit a un redemarrage, ce que ne faisait pas l historique.
  winningsKeys: Array.isArray(wallet?.winningsKeys) ? wallet.winningsKeys.slice(-MAX_TRACKED_WINNINGS_KEYS) : [],
    // Meme raison pour les retraits : l'historique est plafonne a 200, et la
    // cle d'idempotence d'un retrait disparaitrait avec lui. Un rejeu passerait
    // alors le controle et declencherait un second versement.
    withdrawalKeys: Array.isArray(wallet?.withdrawalKeys) ? wallet.withdrawalKeys.slice(-MAX_TRACKED_WITHDRAWAL_KEYS) : [],
  // La file de reconciliation des retraits « peut-etre partis » doit SUIVRE le
  // portefeuille dans toute ecriture, et pas seulement les marquages issus de
  // `tagWalletTransaction`. Le normalisateur ne la copiait pas : un depot, un
  // retrait ou un gain — n'importe quelle mutation via
  // `updateWalletSnapshot` — reconstruisait le portefeuille SANS elle, et une
  // dette encore en attente sortait de la file sans aucun evenement visible.
  // Elle ne survivaient alors qu'a l'historique, plafonne a 200 : au-dela,
  // les remboursements attendus disparaissaient a jamais.
  payoutsEnAttente: Array.isArray(wallet?.payoutsEnAttente) ? wallet.payoutsEnAttente : [],
  // P4 C2 (audit-3) : registre dedie du cumul des retraits sur 24 h. La meme
  // raison que `payoutsEnAttente` : l'historique est plafonne a 200 entrees,
  // et un cumul y lu disparaissait des qu'un joueur le bourrait de
  // transactions sans retrait. Ce registre n'est pas plafonne, purge au fil
  // de l'eau des entrees sorties de la fenetre par le moteur (`pushRetraitCumul`).
  // Il vit DANS le portefeuille : il survit a un redemarrage.
  retraitCumul: Array.isArray(wallet?.retraitCumul) ? wallet.retraitCumul : [],
});

/**
 * Valeurs par defaut d'un compte neuf.
 *
 * `trustScore` et `levelCODM` doivent partager UNE source de verite : avant,
 * la creation prenait 100 pendant que la normalisation retombait sur 0, donc
 * un compte dont le champ disparait au rechargement changeait de score sans
 * aucune decision de jeu. `levelCODM` vaut 1 (niveau de depart CODM).
 */
export const DEFAULT_TRUST_SCORE = 100;
export const DEFAULT_LEVEL_CODM = 1;

/**
 * Lit un nombre en respectant un 0 VOLONTAIRE.
 * `Number(x || defaut)` transforme un 0 decide en valeur par defaut : un
 * score de confiance a 0 (compte suspendu) remontait a 100 a la construction
 * du compte. `??` ne remplace que null/undefined/NaN.
 */
const numberOr = (value, fallback) => {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const MAX_TRACKED_SETTLEMENT_KEYS = 500;

/**
 * Applique les effets de bord d'un reglement UNE FOIS par competition.
 *
 * L'argent avait deja sa garde d'idempotence (`winningsKeys`), mais pas les
 * STATISTIQUES : `patchUserFor*Outcome` appliquait son updater sans condition.
 * Un reglement rejoue — apres un echec de persistance, une resoumission admin,
 * une reprise de cron — recredite zero ZC mais remettait `wins`,
 * `totalEarnings`, l'elo, `leaguesPlayed`, `tournamentsWon` et l'XP une seconde
 * fois. Le portefeuille etait sur, le classement faux.
 *
 * Meme principe que pour les gains : une cle posee dans le payload du compte,
 * donc ni plafonnee comme l historique, ni perdue au redemarrage.
 *
 * @param {string} userId
 * @param {string} key - unique par joueur ET par competition (ex. `match:M-42`)
 * @param {(user: object) => object} updater
 */
export const applyUserSettlementOnce = async (userId, key, updater) => {
  if (!userId || !key) return null;
  if (!getUserById(userId)) return null;
  return await updateUserAccount(userId, (user) => {
    const deja = Array.isArray(user.settlementKeys) ? user.settlementKeys : [];
    if (deja.includes(key)) return user;
    const next = updater(structuredClone(user));
    next.settlementKeys = [...deja, key].slice(-MAX_TRACKED_SETTLEMENT_KEYS);
    return next;
  });
};

export const sanitizeUserPayload = (payload) => {
  if (!payload) return null;
  const wallet = normalizeWalletSnapshot(payload.wallet);
  return {
    ...payload,
    wallet,
    walletBalance: roundAmount(wallet.cashBalance + wallet.bonusBalance),
    trustScore: numberOr(payload.trustScore, DEFAULT_TRUST_SCORE),
    levelCODM: numberOr(payload.levelCODM, DEFAULT_LEVEL_CODM),
  };
};

export const sanitizePublicUserPayload = (payload) => {
  if (!payload) return null;
  // `covenant` rejoint `legal` dans les champs internes : la date et la
  // version du serment concernent le COMPTE (route authentifiee), pas une
  // vitrine publique. Aucun ecran public n'en a besoin aujourd'hui.
  const { wallet, walletBalance, email, phone, legal, covenant, ...publicFields } = payload;
  return {
    ...publicFields,
    trustScore: numberOr(payload.trustScore, DEFAULT_TRUST_SCORE),
    levelCODM: numberOr(payload.levelCODM, DEFAULT_LEVEL_CODM),
  };
};

/**
 * Hash a password using scrypt with a random 16-byte salt.
 * @param {string} password - Plaintext password
 * @returns {Promise<string>} Hash string in "salt:digest" hex format
 */
export const hashPassword = async (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  // NOTE: Salt is passed as hex string (UTF-8), not as Buffer.
  // This reduces effective entropy but is consistent between hash and verify.
  const digest = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${digest}`;
};

/**
 * Verify a password against a stored "salt:digest" hash using timing-safe comparison.
 * @param {string} password - Plaintext password to verify
 * @param {string} passwordHash - Stored hash in "salt:digest" format
 * @returns {Promise<boolean>} True if password matches
 */
/**
 * L'email est-il disponible pour CE compte (unicite) ?
 *
 * L'index d'authentification est deja cle par email : si une autre personne
 * l'occupe, la reponse doit le dire AVANT d'ecrire, sinon deux comptes se
 * partageraient un identifiant de connexion.
 *
 * @param {string} email
 * @param {string} userId - compte qui demande (exclu du controle)
 * @returns {boolean}
 */
export const isEmailAvailable = (email, userId) => {
  const key = normalizeEmailKey(String(email || ''));
  if (!key) return false;
  const owner = memoryPasswordHashes.get(key)?.[0];
  return !owner || owner === userId;
};

export const verifyPassword = async (password, passwordHash) => {
  if (!passwordHash?.includes(':')) return false;
  const [salt, expectedDigest] = passwordHash.split(':');
  // NOTE: Uses same hex string salt as hashPassword for consistency.
  const actualDigest = (await scryptAsync(password, salt, 64)).toString('hex');
  const expectedBuffer = Buffer.from(expectedDigest, 'hex');
  const actualBuffer = Buffer.from(actualDigest, 'hex');
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
};

// ─── Supabase helpers ───────────────────────────────────────────────────────
const sbCatch = (label, err) => { log.error(`[SB] ${label}`, { error: err?.message || String(err) }); };

/** Fire-and-forget: sbUpsert that won't throw even if unawaited. */
/**
 * Execute un effet Supabase best-effort sans jamais bloquer l'appelant.
 *
 * `Promise.resolve()` encapsule le retour : les query builders PostgREST sont
 * des thenables (`.then` uniquement dans @supabase/postgrest-js 2.x, pas de
 * `.catch`). Les passer directement provoquait `fn(...).catch is not a
 * function` — une exception non rattrapee dans un setInterval, donc
 * `process.exit(1)` via le gestionnaire uncaughtException, et un crash en
 * boucle du service. Mieux vaut une fonction qui echoue silencieusement
 * qu'un arret de production.
 */
export const sbFire = (label, fn) => {
  try {
    Promise.resolve().then(() => fn()).catch((e) => sbCatch(label, e));
  } catch (e) {
    sbCatch(label, e);
  }
};

export const sbUpsert = async (table, data) => {
  if (!supabase) return;
  const { error } = await supabase.from(table).upsert(data);
  if (error) {
    log.error(`${table} upsert error`, { message: error.message, code: error.code, detail: error.detail });
    return false;
  }
  return true;
};

/**
 * INSERT qui REFUSE un doublon, la ou `sbUpsert` le reecrit.
 *
 * Un upsert sur une cle primaire met a jour la ligne existante et renvoie
 * donc succes. Pour une reservation idempotente, c'est exactement l'inverse
 * de ce qu'on veut : deuxtraitements concurrents du meme identifiant
 * „gagneraient" tous les deux la reservation, et le second ecraserait la
 * premiere au lieu d'echouer.
 *
 * L'upsert n'etait sur que par une fenetre entre le SELECT de verification
 * et l'ecriture. Le verrou en memoire ne la fermait qu'a l'interieur d'un
 * SEUL processus : or un deploiement Render laisse un instant l'ancienne et
 * la nouvelle instance servir en parallele, et les deux pouvait crediter la
 * meme transaction.
 *
 * Le code 23505 est la violation d'unicite Postgres : c'est le signal
 * attendu, pas une panne.
 *
 * @returns {Promise<boolean>} `true` si la ligne a ete inseree, `false` si
 * elle existait deja ou si l'ecriture a echoue
 */
const sbInsert = async (table, data) => {
  if (!supabase) return;
  const { error } = await supabase.from(table).insert(data);
  if (!error) return true;
  if (error.code === '23505') return false; // deja traite : doublon attendu
  log.error(`${table} insert error`, { message: error.message, code: error.code, detail: error.detail });
  return false;
};

const sbDelete = async (table, filters) => {
  if (!supabase) return;
  let q = supabase.from(table).delete();
  for (const [col, val] of Object.entries(filters)) {
    q = q.eq(col, val);
  }
  const { error } = await q;
  if (error) log.error(`${table} delete error`, { message: error.message });
};

/** Comme sbDelete mais remonte l'échec (opérations destructrices). */
const sbDeleteStrict = async (table, filters) => {
  if (!supabase) return false;
  try {
    let q = supabase.from(table).delete();
    for (const [col, val] of Object.entries(filters)) {
      q = q.eq(col, val);
    }
    const { error } = await q;
    if (error) {
      log.error(`${table} strict delete error`, { message: error.message });
      return false;
    }
    return true;
  } catch (err) {
    log.error(`${table} strict delete error`, { message: err.message });
    return false;
  }
};

const sbDeleteMulti = async (table, col, values) => {
  if (!supabase || values.length === 0) return;
  const { error } = await supabase.from(table).delete().in(col, values);
  if (error) log.error(`${table} delete-in error`, { message: error.message });
};

const sbUpdate = async (table, filters, patch) => {
  if (!supabase) return false;
  let q = supabase.from(table).update(patch);
  for (const [col, val] of Object.entries(filters)) {
    q = q.eq(col, val);
  }
  const { error } = await q;
  if (error) {
    log.error(`${table} update error`, { message: error.message, code: error.code });
    return false;
  }
  return true;
};

// ─── Concurrence multi-instance : révision conditionnelle ────────────────────
//
// Le verrou de `mutex.mjs` est un verrou de PROCESSUS : il sérialise les
// mutations dans UNE instance, et rien entre deux. Pendant un déploiement,
// Render fait coexister l'ancienne et la nouvelle instance ; les deux lisent le
// même instantané du portefeuille et la dernière écrase la première. Sur de
// l'argent, c'est une perte silencieuse : `/api/health` reste vert.
//
// Le remède est un compteur `revision` : on lit la révision en base, on calcule,
// puis on n'écrit QUE si elle est toujours celle-là. Si une autre instance a
// écrit entre-temps, la mise à jour ne touche AUCUNE ligne et le calcul est
// rejoué sur un état frais.
//
// POURQUOI UN HELPER CENTRALISE
// -----------------------------
// La révision ne protège que si TOUTE écriture de `app_users` la fait avancer.
// Conditionner un seul chemin sur cinq donnerait une protection réelle pour un
// seul d'entre eux, tout en donnant l'apparence de couvrir tous les autres :
// bien pire que le risque assumé, parce qu'on cesse alors de chercher.
//
// D'où l'invariant ci-dessous : plus aucun `sbUpsert('app_users', …)` n'existe
// en dehors de `ecrireUserRow`, qui fait avancer la révision par construction.
// Un test le vérifie sur la source.

/** Nombre de tentatives avant de renvoyer au client un refus rejouable. */
const OCC_MAX_TENTATIVES = 4;

/** Resultat d'une ecriture conditionnelle. */
const OCC_OK = 'ok';
const OCC_CONFLIT = 'conflit';
const OCC_ECHEC = 'echec';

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
const occStateSupporte = async () => {
  if (stateRevisionSupported !== null) return stateRevisionSupported;
  if (!supabase) { stateRevisionSupported = false; return false; }
  try {
    const { error } = await supabase.from('state_snapshots').select('kind,entity_id,revision').limit(1);
    stateRevisionSupported = !error;
  } catch {
    stateRevisionSupported = false;
  }
  if (!stateRevisionSupported) {
    log.warn(
      'Colonne state_snapshots.revision absente : écritures inconditionnelles (fenêtre multi-instance ouverte sur les collections)',
      { attendu: 'voir supabase/migrate-state-revision.sql' },
    );
  }
  return stateRevisionSupported;
};

/** Test hook : force l'état de la sonde collections (`null` pour re-sonder). */
export const setStateRevisionSupportedPourTest = (valeur) => { stateRevisionSupported = valeur; };

/**
 * Écriture conditionnelle d'un snapshot : ne touche la ligne que si sa
 * révision est toujours celle observée. 0 ligne = conflit (une autre
 * instance a écrit), 1 ligne = succès.
 */
const ecrireStateEntitySiRevision = async (kind, entityId, revisionObservee, payload) => {
  const { data, error } = await supabase
    .from('state_snapshots')
    .update({ payload, revision: revisionObservee + 1, updated_at: getNow() })
    .eq('kind', kind)
    .eq('entity_id', entityId)
    .eq('revision', revisionObservee)
    .select('entity_id');
  if (error) return OCC_ECHEC;
  const touched = Array.isArray(data) ? data.length : 0;
  return touched === 1 ? OCC_OK : OCC_CONFLIT;
};

/**
 * Relit UNE ligne `state_snapshots` (revision + payload).
 *
 * Sert au traitement d un conflit d ecriture : l etat frais de l autre
 * instance doit pouvoir etre ADOPTE, sinon la revision locale n avance
 * jamais et l entite reste definitivement inecrivable.
 *
 * @returns {Promise<{revision: number, payload: object}|null>} null si la
 *   ligne n existe plus (suppression concurrente) ou si la lecture echoue.
 */
const rechargerStateEntity = async (kind, entityId) => {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('state_snapshots')
    .select('revision, payload')
    .eq('kind', kind)
    .eq('entity_id', entityId)
    .limit(1);
  if (error) {
    log.error('Lecture state_snapshots impossible', { kind, entityId, message: error.message });
    return null;
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    revision: Number(row.revision) || 0,
    payload: row.payload,
  };
};

/**
 * Test hook : place un payload arbitraire dans le cache memoire.
 *
 * Sert a reproduire la situation multi-instance ou une instance n'a pas encore
 * recharge les ecritures d'une autre. Sans ca, impossible de tester le cas
 * central de `updateUserAccount` : une ecriture anterieure que la memoire
 * presente encore comme etant l'etat courant.
 *
 * Reserve aux tests : en production, un cache coherent est la regle.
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

const sbSelect = async (table, filters = {}, columns = '*') => {
  if (!supabase) return [];
  let q = supabase.from(table).select(columns);
  for (const [col, val] of Object.entries(filters)) {
    q = q.eq(col, val);
  }
  const { data, error } = await q;
  if (error) {
    log.error(`${table} select error`, { message: error.message });
    return [];
  }
  return data || [];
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
export const listUserReports = async ({ status, targetId, limit = 50, offset = 0 } = {}) => {
  // Mode memoire : il n y a aucune table. On le dit plutot que de renvoyer
  // une liste vide que l admin lirait comme « aucune sanction en cours ».
  if (!supabase) return { ok: true, reports: [], total: 0, degraded: true };

  // Les colonnes de moderation sont SELECTIONNEES : `status` et `severity`
  // sont utilisees plus bas, et la file d affichage s en sert pour classer
  // le plus grave en premier. Sans elles dans le SELECT, PostgREST ne les
  // renverrait pas et la gravite tomberait toujours a « a qualifier ».
  let q = supabase.from('user_reports').select(
    'id, payload, created_at, status, severity, resolution, sanction_id, reviewed_by, reviewed_at',
    { count: 'exact' }
  );
  if (status) q = q.eq('status', status);
  if (targetId) q = q.eq('target_id', targetId);
  const { data, error, count } = await q
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    log.error('Erreur de lecture de user_reports', { message: error.message, code: error.code });
    return { ok: false, reports: [], total: 0 };
  }

  const reports = (data || []).map((row) => {
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    return {
      id: row.id,
      // Le payload est la source de verite historique ; les colonnes servent
      // au filtrage. On lit le payload et on complete avec la colonne, ce qui
      // rend la lecture robuste aux lignes ecrites avant leur remplissage.
      reporterId: payload.reporterId ?? row.reporter_id ?? null,
      reporterPseudo: payload.reporterPseudo ?? '',
      targetId: payload.targetId ?? row.target_id ?? null,
      reason: payload.reason ?? row.reason ?? 'other',
      description: payload.description ?? '',
      // Gravite calculee a l ecriture. Absente sur les lignes plus
      // anciennes : elle est alors recalculee a la lecture, ce qui evite
      // d afficher « a qualifier » pour un harcelement deja signale.
      severity: row.severity || severityForReason(payload.reason ?? row.reason ?? 'other'),
      status: row.status || payload.status || 'pending',
      resolution: row.resolution || null,
      sanctionId: row.sanction_id || null,
      reviewedBy: row.reviewed_by || null,
      reviewedAt: row.reviewed_at || null,
      createdAt: row.created_at || payload.createdAt || null,
    };
  });

  return { ok: true, reports, total: typeof count === 'number' ? count : reports.length };
};

// ─── Load from Supabase on startup ──────────────────────────────────────────
/**
 * Load all data from Supabase into in-memory Maps on startup.
 * Populates users, sessions, chat, state snapshots, friends, blocks, notifications, etc.
 * @returns {Promise<boolean>} True if users were loaded successfully
 */
export const loadFromSupabase = async () => {
  if (!supabase) {
    log.warn('No Supabase client — running from memory only');
    await ensureSeedAdmin();
    ensureGlobalChatChannel();
    stateTrusted = true; // mode mémoire : la base EST l'état
    // `true` et non `false` : l'état est complet (en mémoire), sinon
    // loadFromSupabaseWithRetry réessayait 3 fois (9 s de boot perdu) et
    // loguait un CRITICAL sur un fonctionnement normal.
    return true;
  }

  // repartir de zéro : sinon un utilisateur supprimé en base entre deux
  // tentatives resterait en mémoire (fantôme) et le chargement suivant
  // verrait un état partiel.
  clearAllMemoryCaches();

  log.info('Chargement depuis Supabase...');
  const t0 = Date.now();

  // PostgREST plafonne chaque réponse à 1000 lignes (max-rows) SANS erreur :
  // au-delà, les lignes suivantes disparaissent SILENCIEUSEMENT (utilisateurs
  // non chargés → sessions nulles, matchs absents, puis purge à l'écriture).
  // On pagine donc explicitement jusqu'à recevoir moins d'une page.
  const PAGE_SIZE = 1000;
  const fetchAllRows = async (table, buildQuery) => {
    const rows = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      let q = supabase.from(table).select('*');
      if (buildQuery) q = buildQuery(q);
      const { data, error } = await q.range(offset, offset + PAGE_SIZE - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      rows.push(...data);
      if (data.length < PAGE_SIZE) break;
      // Garde-fou : évite une boucle infinie si l'API ignore `range`.
      if (rows.length > 200_000) {
        log.error('Pagination aborted — suspiciously large table', { table, rows: rows.length });
        break;
      }
    }
    return rows;
  };

  try {
    // Users
    const users = await fetchAllRows('app_users');
    {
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
    }
    log.info('Users loaded', { count: memoryUsers.size });

    // Auth sessions. La colonne `token` contient l'empreinte SHA-256 du
    // token, pas le token : une session deja expiree est ignoree plutot que
    // rechargee.
    const authSessions = await fetchAllRows('auth_sessions');
    for (const s of authSessions) {
      if (!s.token || !s.user_id) continue;
      if (s.expires_at && new Date(s.expires_at) <= new Date()) continue;
      memoryAuthSessions.set(s.token, {
        tokenHash: s.token,
        userId: s.user_id,
        issuedAt: s.issued_at,
        expiresAt: s.expires_at,
        // Sans cette restauration, la filiation et la borne absolue ne
        // vivaient qu'entre deux redemarrages : apres un deploiement, un logout
        // ne remontait plus la chaine (la mere restait valable) et chaque
        // rotation repartait de 30 jours neuf.
        absoluteExpiresAt: s.absolute_expires_at
          || new Date(Date.parse(s.issued_at || 0) + SESSION_ABSOLUTE_LIFETIME_MS).toISOString(),
        supersedes: s.supersedes || null,
      });
    }

    // Realtime sessions
    const rtSessions = await fetchAllRows('realtime_sessions');
    for (const s of rtSessions) {
      if (!s.token || !s.user_id) continue;
      if (s.expires_at && new Date(s.expires_at) <= new Date()) continue;
      memoryRealtimeSessions.set(s.token, { tokenHash: s.token, userId: s.user_id, pseudo: s.pseudo, role: s.role, issuedAt: s.issued_at, expiresAt: s.expires_at });
    }

    // Chat channels
    const channels = await fetchAllRows('chat_channels');
    for (const ch of channels) {
      memoryChatChannels.set(ch.id, normalizeChatChannelPayload(ch.payload));
    }

    // Chat messages (bornés : 5000 plus récents)
    const messages = await fetchAllRows('chat_messages', (q) =>
      q.order('created_at', { ascending: false }).limit(5000)
    );
    {
      const byChannel = new Map();
      for (const msg of messages.reverse()) {
        const parsed = normalizeChatMessagePayload(msg.payload);
        if (!byChannel.has(msg.channel_id)) byChannel.set(msg.channel_id, []);
        byChannel.get(msg.channel_id).push(parsed);
      }
      for (const [chId, msgs] of byChannel) {
        memoryChatMessages.set(chId, msgs);
      }
    }

    // State snapshots (populate both old flat map and new per-kind map)
    const snapshots = await fetchAllRows('state_snapshots');
    for (const snap of snapshots) {
      memoryStateSnapshots.set(`${snap.kind}:${snap.entity_id}`, snap.payload);
      if (!memoryStateByKind.has(snap.kind)) memoryStateByKind.set(snap.kind, new Map());
      memoryStateByKind.get(snap.kind).set(snap.entity_id, snap.payload);
      const rv = Number(snap.revision);
      memoryStateRevisions.set(`${snap.kind}:${snap.entity_id}`, Number.isFinite(rv) ? rv : 0);
    }

    // Friend requests
    const friendReqs = await fetchAllRows('friend_requests');
    for (const fr of friendReqs) {
      memoryFriendRequests.set(fr.id, fr);
    }

    // Friendships (populate both Set and per-user index)
    const friendships = await fetchAllRows('friendships');
    for (const f of friendships) {
      memoryFriendships.add(`${f.user_id_1}:${f.user_id_2}`);
      if (!memoryFriendshipsByUser.has(f.user_id_1)) memoryFriendshipsByUser.set(f.user_id_1, new Set());
      memoryFriendshipsByUser.get(f.user_id_1).add(f.user_id_2);
    }

    // Blocks (populate both Set and per-user index)
    const blocks = await fetchAllRows('user_blocks');
    for (const b of blocks) {
      memoryUserBlocks.add(`${b.blocker_id}:${b.blocked_id}`);
      if (!memoryBlocksByUser.has(b.blocker_id)) memoryBlocksByUser.set(b.blocker_id, new Set());
      memoryBlocksByUser.get(b.blocker_id).add(b.blocked_id);
    }

    // Notifications (populate both map and per-user unread index)
    const notifs = await fetchAllRows('user_notifications', (q) =>
      q.order('created_at', { ascending: false }).limit(5000)
    );
    for (const n of notifs) {
      memoryNotifications.set(n.id, {
        id: n.id, userId: n.user_id, type: n.type, title: n.title,
        message: n.message, priority: n.priority, actionUrl: n.action_url,
        metadata: n.metadata, isRead: n.is_read, createdAt: n.created_at,
      });
      if (!n.is_read) {
        if (!memoryUnreadByUser.has(n.user_id)) memoryUnreadByUser.set(n.user_id, new Set());
        memoryUnreadByUser.get(n.user_id).add(n.id);
      }
    }

    // Push subscriptions
    const subs = await fetchAllRows('push_subscriptions');
    for (const s of subs) {
      // P9 C1 (audit-3) : fusionner la colonne user_id dans le payload
      // memoire - le front ne l'envoie pas, donc sans cette fusion une
      // souscription reloadee n'appartenait a personne : 0 notification
      // apres chaque redemarrage.
      memoryPushSubscriptions.set(s.endpoint, { ...s.payload, userId: s.user_id });
    }

    // Processed transactions (FedaPay idempotency)
    const processed = await fetchAllRows('processed_transactions', (q) => q.select('transaction_id'));
    for (const p of processed) {
      memoryProcessedTransactions.add(p.transaction_id);
    }

    // Probe `login_attempts` AVANT le log de fin de chargement, et hors du
    // try/catch global : cette table est OPTIONNELLE. Elle porte l'etat de
    // verrouillage de connexion, qui doit survivre a un redemarrage. Si elle
    // n'existe pas encore, `fetchAllRows` leve (table absente = erreur de
    // requete) et entrainnerait `stateTrusted = false` : TOUTES les ecritures
    // d'etat seraient refusees alors que la base est parfaitement saine. Le
    // serveur demarrerait en lecture seule a cause d'une migration en attente.
    await probeLoginAttemptsTable();

    // Idem pour la colonne OCC : elle porte la protection multi-instance.
    // Elle est OPTIONNELLE elle aussi (une base d'avant l'OCC n'a pas la
    // colonne), et sa sonde ne doit jamais faire tomber `stateTrusted` : on
    // demarre en ecriture non conditionnelle, on le signale, et on rend
    // l'etat consultable dans `/api/health`.
    await occSupporte();
    await occStateSupporte();

    // Idem pour la table du secret 2FA admin : toleratee aussi a l'absence
    // (une base d'avant la 2FA n'a pas la table), mais l'etat doit etre
    // visible dans `/api/health` — une ecriture de secret echouee en silence
    // ne se verrait qu'au redemarrage suivant. Cf. 03-securite.md 16.9.
    await probeAdminTotpTable();

    // Idem pour l'historique de sanctions : tolerant a l'absence de table.
    // Un joueur banni ne doit PAS redevenir jouable parce que le serveur a
    // demarre sans la table — mais mieux vaut demarrer et le signaler dans
    // `/api/health` que refuser de démarrer.
    sanctionsPersisted = await loadSanctions();
    if (!sanctionsPersisted) {
      log.warn('user_sanctions non chargé : les bannissements ne survivront pas au redémarrage');
    }

    log.info('Loaded from Supabase', { durationMs: Date.now() - t0, users: memoryUsers.size, channels: memoryChatMessages.size || memoryChatChannels.size, snapshots: memoryStateSnapshots.size });
  } catch (err) {
    // Un échec de table NE doit pas laisser le serveur démarrer « à moitié » :
    // les kinds non chargés renverraient [] et le premier replaceStateCollection
    // purgerait la table correspondante en base.
    log.error('Erreur de chargement depuis Supabase', { message: err.message, stack: err.stack });
    stateLoadError = err.message;
    stateTrusted = false;
    return false;
  }

  // ensureSeedAdmin / ensureGlobalChatChannel doivent tourner même après un load
  // raté, sinon le `return false` court-circuite le seed et l'admin n'existe
  // pas en mémoire (modération inaccessible jusqu'au redémarrage).
  await ensureSeedAdmin();
  ensureGlobalChatChannel();
  // Une base vide est un état LÉGITIME (fresh deploy) : on ne se base pas sur
  // memoryUsers.size, sinon 3 tentatives (9 s) pour rien + un log CRITICAL
  // faux positif. Ce qui compte, c'est qu'aucune exception n'a été levée.
  stateLoadError = null;
  stateTrusted = true;
  return true;
};

// Retry wrapper — retries up to 3 times with exponential backoff
/**
 * Load from Supabase with exponential backoff retry on failure.
 * @param {number} maxRetries - Maximum number of attempts (default 3)
 * @returns {Promise<boolean>} True if load succeeded within retries
 */
export const loadFromSupabaseWithRetry = async (maxRetries = 3) => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const ok = await loadFromSupabase();
    if (ok) return true;
    if (attempt < maxRetries) {
      const delay = attempt * 3000;
      log.warn(`Load attempt ${attempt}/${maxRetries} failed — retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  log.error(`All ${maxRetries} load attempts failed — running with empty state`);
  return false;
};

// Force reload from Supabase (admin endpoint)
const reloadMutex = new Mutex();
let reloadInProgress = false;

/**
 * L'état mémoire est-il complet et cohérent avec la base ?
 *
 * `false` après un chargement Supabase raté (ou interrompu). Tant que ce
 * drapeau est faux, TOUTE écriture d'état est refusée : sinon le premier
 * `replaceStateCollection` part d'un état partiel et supprime en base tout ce
 * qui n'est pas dans son batch (tous les matchs, tournois et ligues).
 */
let stateTrusted = !supabase;
let stateLoadError = null;

// Identite de CETTE instance. Pendant un deploiement, Render fait
// coexister l'ancienne et la nouvelle instance : les deux servent en
// parallele, avec deux etats en memoire differents. C'est une limite
// CONNUE et BORNEE (le garde-fou multi-processus ne voit pas ce cas,
// cf. single-process-guard.mjs), mais elle doit etre VISIBLE : un
// operateur qui voit deux identites sur la sonde publique sait qu'une
// fenetre multi-instance est ouverte.
//
// Le calcul vit dans `instance-id.mjs` (module feuille) : le bail de cron
// l'utilise aussi, pour designer le proprietaire du bail — et il ne doit
// pas y avoir deux definitions qui divergent.
const PROCESS_STARTED_AT = new Date().toISOString();

export const getInstanceInfo = () => ({
  instanceId: INSTANCE_ID,
  processStartedAt: PROCESS_STARTED_AT,
  pid: process.pid,
});

// Recuperation apres panne : une ecriture d etat qui echoue parce que la
// base ne repondait plus laisse l etat « fiable » sur le papier, alors
// qu il ne l est plus. Le drapeau est donc rabaisse et un rechargement
// est programme — sans bloquer les ecritures (une panne transitoire ne
// doit pas arreter la plateforme).
let stateRecoveryTimer = null;
// Echecs d ecriture CONSECUTIFS : le rechargement n est programme qu au
// troisieme. Il vide les caches memoire avant de recharger, donc un
// declenchement sur chaque hoquet serait disproportionne.
let stateWriteFailures = 0;
const scheduleStateRecovery = () => {
  if (stateRecoveryTimer || reloadInProgress) return;
  stateRecoveryTimer = setTimeout(async () => {
    stateRecoveryTimer = null;
    // `forceReloadFromSupabase` RENVOIE un booleen (il n leve pas) : un
    // `try/catch` ici ne verrait jamais l echec, et le compteur serait remis
    // a zero alors que l etat n a pas ete recharge. C'est ce qui se
    // passait : le journal annoncait « Etat recharge » sur un echec.
    const ok = await forceReloadFromSupabase();
    if (ok) {
      stateWriteFailures = 0;
      log.info('État recharge après panne d écriture');
    } else {
      // L etat est-charge est parti dans le vide sans etre remplace :
      // `loadFromSupabase` a pose `stateTrusted = false`. Les ecritures
      // restent refusees (fail closed) — c'est le meme arbitrage qu au boot.
      log.error('Rechargement de l\'état après panne : échec', {
        consecutiveFailures: stateWriteFailures,
      });
      // On retente : une base revenue ne doit pas laisser le serveur en
      // lecture seule pour le reste de sa vie.
      scheduleStateRecovery();
    }
  }, 5000);
  if (typeof stateRecoveryTimer.unref === 'function') stateRecoveryTimer.unref();
};

/**
 * Signale une ecriture d etat IMPOSSIBLE (base injoignable ou trop lente).
 *
 * L etat n est pas declare « non fiable » sur-le-champ : cela refuserait
 * TOUTES les ecritures, y compris sur une panne passagere. Mais l anomalie
 * est consignee (visible dans `/api/health`) et un rechargement est programme
 * apres trois echecs consecutifs.
 */
export const markStateWriteFailure = (error) => {
  stateWriteFailures += 1;
  stateLoadError = `Ecriture impossible : ${error?.message || String(error)}`;
  log.error('Écriture d\'état impossible', {
    message: error?.message || String(error),
    consecutiveFailures: stateWriteFailures,
  });
  if (stateWriteFailures >= 3) scheduleStateRecovery();
};

export const isReloadInProgress = () => reloadInProgress;
export const isStateTrusted = () => stateTrusted;
export const getStateLoadError = () => stateLoadError;
/** Test hook : bascule `stateTrusted` sans chargement complet. */
export const setStateTrustedPourTest = (valeur) => { stateTrusted = Boolean(valeur); };

/** Vider tous les caches mémoire (avant un (re)chargement complet). */
const clearAllMemoryCaches = () => {
  memoryUsers.clear();
  pseudoKeys.clear();
  gameIdKeys.clear();
  memoryAdminIds.clear();
  memoryPasswordHashes.clear();
  memoryAuthSessions.clear();
  memoryRealtimeSessions.clear();
  memoryChatChannels.clear();
  memoryChatMessages.clear();
  memoryChatReads.clear();
  memoryStateSnapshots.clear();
  memoryStateByKind.clear();
  // Les evictions sont remises a zero : la memoire va etre reconstruite
  // depuis la base, donc l ecart observe n aura plus de sens.
  memoryStateEvictions.clear();
  // Les revisions suivent : une revision conservee pour une entite
  // absente de la memoire ferait passer le prochain ecriture en
  // branche CONDITIONNELLE alors que la ligne n existe pas en base :
  // l entite ne pourrait plus jamais etre creee (409 definitif).
  memoryStateRevisions.clear();
  memoryFriendRequests.clear();
  memoryFriendships.clear();
  memoryFriendshipsByUser.clear();
  memoryUserBlocks.clear();
  memoryBlocksByUser.clear();
  memoryNotifications.clear();
  memoryUnreadByUser.clear();
  memoryProcessedTransactions.clear();
  memoryPushSubscriptions.clear();
  loginAttempts.clear();
};

/**
 * Force a full reload from Supabase, clearing all in-memory caches first.
 * Mutex-protected: only one reload can run at a time.
 * @returns {Promise<boolean>} True if reload succeeded
 */
export const forceReloadFromSupabase = async () => {
  const release = await reloadMutex.acquire();
  reloadInProgress = true;
  log.warn('Rechargement forcé — les opérations en cours peuvent voir des données périmées');
  try {
    clearAllMemoryCaches();
    const ok = await loadFromSupabase();
    return ok;
  } finally {
    reloadInProgress = false;
    release();
  }
};

// Health check info
/**
 * Return health check info: Supabase connection status and in-memory collection sizes.
 * @returns {{ supabaseConnected: boolean, usersInMemory: number, adminsInMemory: number, channelsInMemory: number, snapshotsInMemory: number }}
 */
export const getHealthInfo = () => ({
  supabaseConnected: !!supabase,
  // Identite de CETTE instance : pendant un deploiement, deux instances
  // servent en parallele. La sonde publique les montre : un operateur qui
  // en voit deux sait qu une fenetre multi-instance est ouverte.
  ...getInstanceInfo(),
  // false = chargement incomplet : toutes les écritures d'état sont refusées
  // pour éviter une purge destructive. Doit remonter en alerte si false.
  stateTrusted,
  stateLoadError,
  usersInMemory: memoryUsers.size,
  adminsInMemory: memoryAdminIds.size,
  channelsInMemory: memoryChatChannels.size,
  snapshotsInMemory: memoryStateSnapshots.size,
  // Dernier controle d'integrite connu (cf. verifyDataIntegrity). Expose pour
  // que /api/health et les metriques puissent dire "l'etat diverge" au lieu de
  // le laisser nuray dans les logs au demarrage.
  integrity: integrityCache
    ? {
      ok: integrityCache.ok,
      checkedAt: new Date(integrityCacheAt).toISOString(),
      stateMismatches: (integrityCache.stateMismatches || []).length,
      walletIssues: (integrityCache.walletIssues || []).length,
    }
    : null,
  // false = le verrouillage de connexion ne survit PAS a un redemarrage tant que
  // la migration `login_attempts` n'est pas jouee. null = pas encore sonde.
  // `rows` distingue une table creee et vide d'une table reellement en service ;
  // `error` donne la cause exacte quand la sonde echoue.
  loginLockoutPersisted: loginAttemptsPersisted,
  // true = la colonne OCC existe, les ecritures sont conditionnelles.
  // false = elle est absente : les ecritures deviennent inconditionnelles et
  // la fenetre multi-instance s'ouvre. null = pas encore sonde.
  occRevisionColumn: revisionSupporte,
  // true = la colonne `state_snapshots.revision` existe, les écritures
  // d'entités sont conditionnelles (CAS). false = absente (migration
  // `supabase/migrate-state-revision.sql` non jouée) : écritures
  // inconditionnelles + fenêtre multi-instance ouverte sur les
  // collections. null = pas encore sonde.
  stateRevisionColumn: stateRevisionSupported,
  // false = les secrets 2FA des admins ne survivent PAS a un redemarrage tant
  // que la table `admin_2fa_secrets` manque. null = pas encore sonde. Miroir
  // de `loginLockoutPersisted` : cf. 03-securite.md 16.9 — l'ecriture du
  // secret peut echouer en silence et le Map recharge vide verrouille
  // l'admin hors des routes sensibles au redemarrage.
  adminTotpPersisted,
  adminTotpError,
  // true = la table `user_sanctions` est lisible : les bannissements
  // survivent au redemarrage. false = absente ; null = pas encore sonde.
  sanctionsPersisted,
  loginAttemptRows: loginAttemptsRows,
  loginAttemptError: loginAttemptsError,
  // true = la table `cron_leases` est lisible : les jobs de fond sont
  // proteges contre l execution en double sur deux instances.
  // false = absente (migration `supabase/migrate-cron-leases.sql` non
  // jouee) : deux instances peuvent balayer le meme etat en parallele.
  // null = pas encore sonde.
  cronLease: getCronLeaseHealth(),
  // true = la table `cron_lease_audit` est lisible : l historique durable
  // des prises de bail est actif. false = absente (migration
  // `supabase/migrate-cron-lease-audit.sql` non jouee) : les baux
  // fonctionnent, mais leur HISTORIQUE n est conserve.
  cronLeaseAudit: getCronLeaseAuditHealth(),
  // Etat de la PURGE de l historique. Une purge qui echoue doit etre
  // visible : c etait le piege corrige (le `limit()` invalide la faisait
  // echouer en silence, et la table grossissait sans que personne ne le voie).
  cronLeaseAuditPurge: getCronLeaseAuditPurgeHealth(),

  // Quel commit tourne EN CE MOMENT. Sans ca, un deploiement manuel en
  // retard est indiscernable d'un probleme : on lisait un log de deploiement
  // d'une version ancienne et on en concluait que le correctif n'etait pas
  // en ligne. Render injecte RENDER_GIT_COMMIT / RENDER_GIT_BRANCH.
  deployedCommit: process.env.RENDER_GIT_COMMIT || null,
  // Dettes de reglement en attente, par moteur.
  //
  // Elles n'etaient visibles que dans les logs : une dette qui s'eternisait —
  // un gain qui ne se verse plus parce que le compte du joueur est en erreur —
  // n'apparaitrait nulle part. Le tableau se lit dans l'etat en memoire, qui
  // est ce que le cron de reprise relit.
  //
  // Une dette non nulle n est pas une panne : c'est une reprise en cours. Mais
  // elle doit etre CONSULTABLE, sinon le seul moyen de la voir est de chercher
  // dans les journaux.
  pendingSettlementDebts: {
    matches: splitPendingDebts('matches'),
    leagues: splitPendingDebts('leagues'),
    tournaments: splitPendingDebts('tournaments'),
  },

  deployedCommitShort: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || null,
  deployedBranch: process.env.RENDER_GIT_BRANCH || null,
});

// Verify data integrity — compares memory count vs Supabase count (cached 60s)
let integrityCache = null;
let integrityCacheAt = 0;
const INTEGRITY_CACHE_TTL = 60_000;

/**
 * Verify data integrity: row counts in memory vs Supabase, plus the wallet
 * invariant.
 *
 * Le controle ne portait que sur `app_users`. Une divergence sur les matchs,
 * tournois, ligues ou lobbies BR passait totalement inaperçue alors que ce
 * sont précisément les collections que `replaceStateCollection` remplace en
 * bloc — donc celles qu'un batch interrompu peut tronquer.
 *
 * Les invariants de portefeuille sont eux verifies en memoire, sans requete :
 * `lockedBalance` doit egaler la somme des `lockedEntries`. Un ecart signifie
 * qu'une mise est bloquee sans reservation (argent perdu) ou qu'une reservation
 * subsiste apres liberation (argent fantome). C'est l'invariant d'argent le
 * plus utile et il ne coute rien a calculer.
 *
 * Results are cached for 60 seconds to avoid hammering the DB.
 * @returns {Promise<{ ok: boolean, memoryUsers?: number, dbUsers?: number, state?: object, walletIssues?: object[], reason?: string }>}
 */
export const verifyDataIntegrity = async () => {
  const now = Date.now();
  if (integrityCache && now - integrityCacheAt < INTEGRITY_CACHE_TTL) {
    return integrityCache;
  }

  if (!supabase) return { ok: false, reason: 'No Supabase client' };

  try {
    const { count: dbUserCount, error } = await supabase
      .from('app_users')
      .select('*', { count: 'exact', head: true });

    if (error) return { ok: false, reason: error.message };

    // Comptage par kind : une seule requete, un `head: true` par collection.
    const stateCounts = {};
    const stateMismatches = [];
    for (const kind of memoryStateByKind.keys()) {
      stateCounts[kind] = memoryStateByKind.get(kind).size;
    }
    const { data: stateRows, error: stateError } = await supabase
      .from('state_snapshots')
      .select('kind, entity_id, revision');

    // COMPARAISON DES REVISIONS : un ecrasement de CONTENU ne change pas le
    // nombre de lignes. Une instance qui ecrase la version d une autre
    // laissait donc le compte intact — et aucune anomalie n etait signalee,
    // ni dans les logs ni dans /api/health. La revision, elle, differe :
    // c est elle qui dit QUELLE version est en base.
    let revisionDivergences = 0;

    if (stateError) {
      log.error('Échec du comptage des instantanes d\'état', { message: stateError.message });
    } else {
      const dbByKind = {};
      for (const row of stateRows || []) {
        dbByKind[row.kind] = (dbByKind[row.kind] || 0) + 1;
      }
      const kinds = new Set([...Object.keys(stateCounts), ...Object.keys(dbByKind)]);
      for (const kind of kinds) {
        const mem = stateCounts[kind] || 0;
        const db = dbByKind[kind] || 0;
        // Les entites EVIQUEES de la memoire restent en base : c est
        // voulu (une entite porte une cagnotte). On les compte donc a part
        // pour ne pas les confondre avec une PERTE.
        const evincees = memoryStateEvictions.get(kind) || 0;
        if (mem + evincees !== db) {
          stateMismatches.push({ kind, memory: mem, evicted: evincees, db, diff: db - (mem + evincees) });
        }
      }

      const dbRevisions = new Map();
      for (const row of stateRows || []) {
        // Une base qui ne renvoie pas de revision ne permet pas la
        // comparaison : on ignore cette entite plutot que de la declarer
        // divergente (faux positif sur une sonde de sante).
        if (row.revision === undefined || row.revision === null) continue;
        dbRevisions.set(`${row.kind}:${row.entity_id}`, Number(row.revision) || 0);
      }
      for (const [key, revision] of memoryStateRevisions) {
        const dbRevision = dbRevisions.get(key);
        // Entite absente de la base : elle a ete supprimee, ou elle
        // n a jamais ete persistee. Ce n est pas une divergence de
        // revision.
        if (dbRevision === undefined) continue;
        if (dbRevision !== revision) revisionDivergences += 1;
      }
    }

    // Invariant d'argent, purely local.
    const walletIssues = [];
    for (const [userId, user] of memoryUsers) {
      const wallet = user?.wallet;
      if (!wallet) continue;
      const entriesTotal = roundAmount(Object.values(wallet.lockedEntries || {})
        .reduce((sum, reservation) => sum + (Number(reservation?.amount) || 0), 0));
      const lockedBalance = roundAmount(wallet.lockedBalance || 0);
      if (Math.abs(entriesTotal - lockedBalance) > 0.01) {
        walletIssues.push({ userId, lockedBalance, entriesTotal, diff: roundAmount(lockedBalance - entriesTotal) });
      }
      if (lockedBalance < -0.01) {
        walletIssues.push({ userId, reason: 'NEGATIVE_LOCKED_BALANCE', lockedBalance });
      }
      // Defence en profondeur : les trois chemins de debit (retrait, pass BR,
      // debit match) verifient le solde avant d'ecrire, donc un solde negatif
      // ne devrait jamais exister. Mais rien ne le verifiait a l'echelle du
      // portefeuille : une future voie de debit oubliee, ou un import
      ///corruption en base, serait invisible jusqu'a ce que le joueur voie un
      // solde negatif. On le detecte ici plutot que dans son ticket.
      const cash = roundAmount(wallet.cashBalance || 0);
      const bonus = roundAmount(wallet.bonusBalance || 0);
      if (cash < -0.01) {
        walletIssues.push({ userId, reason: 'NEGATIVE_CASH_BALANCE', cashBalance: cash });
      }
      if (bonus < -0.01) {
        walletIssues.push({ userId, reason: 'NEGATIVE_BONUS_BALANCE', bonusBalance: bonus });
      }
      // On ne peut pas verrouiller plus que ce qu'on possede : la somme des
      // reservations ne peut pas depasser le total disponible.
      // Le verrou NET reste donc `entriesTotal === lockedBalance` (deja teste
      // plus haut) : comparer `lockedBalance` a `cash+bonus` flaguait tout
      // wallet ENTIEREMENT verrouille (cash 0, locked 100) comme corrompu,
      // alors qu'il est sain. Supprime — aucun etat reel ne peut etre
      // detecte par cette comparison que l'egalite ci-dessus ne voit pas.
      const disponible = roundAmount(cash + bonus);
      // Le total affiche est derive des deux soldes : un ecart signifie
      // qu'une ecriture a modifie l'un sans recomputer l'autre.
      const total = roundAmount((user.walletBalance === undefined ? disponible : Number(user.walletBalance)) || 0);
      if (Math.abs(total - disponible) > 0.01) {
        walletIssues.push({
          userId,
          reason: 'WALLET_BALANCE_MISMATCH',
          walletBalance: roundAmount(total),
          derived: disponible,
          diff: roundAmount(total - disponible),
        });
      }
    }

    const memoryCount = memoryUsers.size;
    const match = memoryCount === dbUserCount
      && stateMismatches.length === 0
      && walletIssues.length === 0
      && revisionDivergences === 0;

    if (!match) {
      log.error('DATA INTEGRITY MISMATCH', {
        memoryUsers: memoryCount,
        dbUsers: dbUserCount,
        diff: dbUserCount - memoryCount,
        stateMismatches,
        walletIssues: walletIssues.slice(0, 20),
        walletIssueCount: walletIssues.length,
      });
    } else {
      log.info('Intégrité des données : OK', {
        users: memoryCount,
        state: stateCounts,
      });
    }

    integrityCache = {
      ok: match,
      memoryUsers: memoryCount,
      dbUsers: dbUserCount,
      revisionDivergences,
      state: stateCounts,
      stateMismatches,
      walletIssues,
    };
    integrityCacheAt = now;
    return integrityCache;
  } catch (err) {
    return { ok: false, reason: err.message };
  }
};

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

/**
 * Verify a user's password without exposing the hash.
 * @param {string} userId
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export const verifyUserPassword = async (userId, password) => {
  const hashEntry = memoryPasswordHashes.get(userId);
  if (!hashEntry) return false;
  return verifyPassword(password, hashEntry[1]);
};

/**
 * Search users by pseudo substring (case-insensitive).
 * @param {string} query - Partial pseudo to search for
 * @param {number} limit - Max results to return (default 20)
 * @returns {object[]} Array of public user payloads matching the query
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

// ─── Leaderboard cache (refreshes every 60s) ────────────────────────────────
let leaderboardCache = null;
let leaderboardCacheAt = 0;
const LEADERBOARD_CACHE_TTL = 60_000;

/**
 * Get the leaderboard: users with matches/earnings sorted by ELO, win rate, then matches.
 * Cached for 60 seconds.
 * @returns {object[]} Ranked leaderboard entries
 */
export const getLeaderboard = () => {
  const now = Date.now();
  if (leaderboardCache && now - leaderboardCacheAt < LEADERBOARD_CACHE_TTL) {
    return leaderboardCache;
  }
  const allUsers = Array.from(memoryUsers.values()).map(sanitizeUserPayload);
  leaderboardCache = allUsers
    .filter((u) => u.stats && (u.stats.totalMatches > 0 || u.stats.totalEarnings > 0))
    .map((u) => ({
      id: u.id,
      pseudo: u.pseudo,
      country: u.country,
      elo: u.stats?.elo || 1200,
      winRate: u.stats?.winRate || 0,
      totalMatches: u.stats?.totalMatches || 0,
      totalEarnings: u.stats?.totalEarnings || 0,
      wins: u.stats?.wins || 0,
      trustScore: numberOr(u.trustScore, DEFAULT_TRUST_SCORE),
      controllerType: u.controllerType,
      rankMJ: u.rankMJ,
      isOnline: u.isOnline || false,
    }))
    .sort((a, b) => b.elo - a.elo || b.winRate - a.winRate || b.totalMatches - a.totalMatches);
  leaderboardCacheAt = now;
  return leaderboardCache;
};

// ─── Public platform stats (landing page, cached 60s) ───────────────────────
let publicStatsCache = null;
let publicStatsCacheAt = 0;
const PUBLIC_STATS_TTL = 60_000;

/**
 * Commission ZOYD reellement encaissée (donnees sensibles : endpoint admin).
 *
 * Deux sources, parce que la carte « COMMISSIONS » du dashboard vaut 0 depuis
 * toujours : elle sommailt `match.zoydFee`, un champ fige a 0 a la creation
 * des matchs. Aucun revenu etait donc visible.
 *
 *  - frais de retrait : `metadata.feeAmount` des transactions `withdraw`
 *    honorees (un payout en echec est rembourse en brut, donc sans fee).
 *  - commissions d'arbitrage : le `arbiterFee` preleve sur le pot, qui part
 *    chez l'arbitre et n'est donc PAS un revenu ZOYD. Expose a part pour que
 *    le dashboard distingue les deux flux.
 *
 * @returns {{ revenue: number, withdrawalFees: number, withdrawalCount: number, arbiterPayouts: number }}
 */
export const getCommissionStats = () => {
  // La lecture des transactions est dans `commission-stats.mjs` : elle est
  // pure, donc testable seule. Elle lit la TRANSACTION (montant reellement
  // verse) et plus le champ `match.arbiterFee`, qui etait fige a la creation
  // sur le pot THEORIQUE — donc faux sur un match au roster incomplet.
  const { withdrawalFees, withdrawalCount, arbiterFees } = sumCommissionTransactions(memoryUsers.values());
  const withdrawalTotal = withdrawalFees;
  const arbiterTotal = arbiterFees;
  return {
    /**
     * REVENU ZOYD. Seule source : la commission de retrait (2 %).
     * C'est le seul chiffre a reporter comme chiffre d'affaires.
     */
    revenue: withdrawalTotal,
    // Detail de la commission de retrait, pour le libelle de l'UI.
    withdrawalFees: withdrawalTotal,
    withdrawalCount,
    /**
     * Sortie de tresorerie : part de cagnotte versee aux arbitres.
     * Volontairement HORS du revenu — l'additionner donnait un
     * « total de commissions » qui majorait le chiffre d'affaires.
     */
    arbiterPayouts: arbiterTotal,
  };
};

/**
 * Compute real platform stats from in-memory state (no PII exposed).
 * - players: active non-admin accounts
 * - matchesPlayed: matches live or finished
 * - zcDistributed: sum of players' totalEarnings
 * - payoutRate: honored withdrawals / total withdrawals (100 when none yet)
 * @returns {{ players: number, matchesPlayed: number, zcDistributed: number, payoutRate: number }}
 */
export const getPublicStats = () => {
  const now = Date.now();
  if (publicStatsCache && now - publicStatsCacheAt < PUBLIC_STATS_TTL) return publicStatsCache;
  let players = 0;
  let zcDistributed = 0;
  let withdrawTotal = 0;
  let withdrawHonored = 0;
  for (const user of memoryUsers.values()) {
    if (user.role === 'admin' || user.isActive === false) continue;
    players++;
    // `stats.totalEarnings` peut manquer sur les anciennes recompenses
    // tournoi. Le journal `prize_win` est la trace comptable : on garde le
    // plus grand des deux, sans jamais additionner les deux (double count).
    let transactionWinnings = 0;
    const txs = user.wallet?.transactions;
    if (Array.isArray(txs)) {
      for (const tx of txs) {
        if (tx?.type === 'prize_win' && tx?.status === 'completed' && Number(tx.amount) > 0) {
          transactionWinnings += Number(tx.amount) || 0;
        }
        if (tx?.type !== 'withdraw') continue;
        withdrawTotal++;
        if (tx.status === 'completed' && tx.metadata?.payoutStatus !== 'failed') withdrawHonored++;
      }
    }
    zcDistributed += Math.max(Number(user.stats?.totalEarnings || 0), transactionWinnings);
  }
  let matchesPlayed = 0;
  try {
    const matches = getStateCollection('matches');
    if (Array.isArray(matches)) {
      for (const m of matches) {
        if (m?.status === 'finished' || m?.status === 'live') matchesPlayed++;
      }
    }
  } catch { /* collections not loaded yet — stats default to 0 */ }
  publicStatsCache = {
    players,
    matchesPlayed,
    zcDistributed: Math.round(zcDistributed),
    payoutRate: withdrawTotal ? Math.round((withdrawHonored / withdrawTotal) * 100) : 100,
  };
  publicStatsCacheAt = now;
  return publicStatsCache;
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
export const getWalletSnapshot = (userId) => getUserById(userId)?.wallet || normalizeWalletSnapshot(defaultWallet);

export const updateWalletSnapshot = async (userId, updater) => {
  const result = await updateUserAccount(userId, (user) => {
    user.wallet = normalizeWalletSnapshot(updater(structuredClone(user.wallet || defaultWallet), structuredClone(user)));
    user.walletBalance = roundAmount(user.wallet.cashBalance + user.wallet.bonusBalance);
    return user;
  });
  notifyWalletUpdated(userId, result);
  return result;
};

// ─── Diffusion temps réel du portefeuille ───────────────────────────────────
//
// Toutes les mutations de solde convergent ici : retraits, versements de
// cagnotte, remises de liga/tournoi/BR, litiges, fim de match. Le serveur
// n'émettait pourtant RIEN : un joueur qui retirait dans un onglet voyait
// l'autre onglet afficher l'ancien solde jusqu'au rechargement complet.
//
// Le montant de cash seule n'aurait pas suffi : une cagnotte figée, des
// entrées en séquestre ou un historique qui bouge changent l'écran sans que
// `walletBalance` soit réécrit. On diffuse donc le portefeuille entier, et le
// client recalcule son total.
let walletUpdateListener = null;

/**
 * Branche la diffusion temps réel (appelé UNE fois au démarrage du serveur).
 *
 * `persistence.mjs` n'a pas accès à `io` : on enregistre donc un rappel plutot
 * que d'y émettre directement.
 *
 * @param {(userId: string, wallet: object) => void} listener
 */
export const onWalletUpdated = (listener) => {
  walletUpdateListener = typeof listener === 'function' ? listener : null;
};

const notifyWalletUpdated = (userId, user) => {
  if (!walletUpdateListener) return;
  try {
    walletUpdateListener(userId, user?.wallet || null);
  } catch (error) {
    // Une diffusion ratée ne doit JAMAIS faire échouer une mutation de solde :
    // l'argent est déjà écrit, l'affichage rattrapera au prochain rafraîchissement.
    log.warn('Diffusion temps reel du portefeuille impossible', { userId, error: String(error?.message || error) });
  }
};

// ─── Idempotence des retraits ───────────────────────────────────────────────
//
// L'historique de transactions est plafonne a 200 entrees par joueur (voir
// `withTransaction`). La cle d'idempotence d'un retrait y etait cherchee :
// au-dela de 200 transactions, elle disparait, et un retry avec la MEME cle
// redébitait le joueur et relancait un second payout Mobile Money.
//
// On tient donc un index dedie, independant de l'historique affiche.
// La cle est retiree quand le retrait est definitivement annule (payout rate
// + remboursement), et hydratee au chargement depuis les portefeuilles deja
// persistes — donc elle survit aussi a un redemarrage.
const memoryWithdrawalKeys = new Map(); // userId -> Set<idempotencyKey>
const MAX_TRACKED_WITHDRAWAL_KEYS = 500;

/**
 * Plafond du nombre de JOUEURS suivis par chaque registre d'idempotence.
 *
 * Le registre lui-meme etait borne (500 cles par joueur), mais le nombre de
 * JOUEURS suivis, lui, ne l'etait pas : une Map entree par joueur, jamais
 * purgee. Sur une base qui accumule les comptes, la RAM du processus
 * grossissait lineairement avec le nombre de joueurs ayant deja retire ou
 * gagne — et ce processus ne redemarre pas (Render le garde en vie).
 *
 * Chaque entree vaut jusqu'a 500 cles (~20 ko) : 5 000 joueurs suivis
 * representent deja ~100 mo de cles en memoire, pour une information qui
 * existe DEJA dans le portefeuille de chaque joueur (champ
 * `wallet.withdrawalKeys` / `wallet.winningsKeys`).
 *
 * INVARIANT : l'eviction est SANS PERTE. Le registre memoire n'est qu'un
 * cache devant le portefeuille ; a la lecture suivante, il est reconstruit
 * depuis le portefeuille (cf. `getWithdrawalKeys` / `getWinningsKeys`).
 * Evicter une entree ne perd donc aucune cle : elle est relue a la demande.
 */
const MAX_TRACKED_KEY_USERS = 5000;

/**
 * Evince l'entree la plus ancienne d'un registre, SAUF celle du joueur
 * demande.
 *
 * PIEGE : `Map.set` sur une cle EXISTANTE ne change pas sa position dans
 * l'ordre d'insertion. Evicter « la plus ancienne » pourrait donc evicter
 * le joueur que l'on vient de servir : il resterait sans index, et
 * `getWithdrawalKeys(...).has(key)` leverait sur `undefined`.
 */
const evicterJoueurRegistre = (map, userId) => {
  if (map.size <= MAX_TRACKED_KEY_USERS) return;
  for (const candidat of map.keys()) {
    if (candidat === userId) continue;
    map.delete(candidat);
    return;
  }
};

/**
 * Les cles d'idempotence des retraits dont le PAIEMENT est en attente.
 *
 * Une telle cle DOIT rester dans le registre : c'est elle qui empeche un
 * rejeu de declencher un second transfert Mobile Money pendant que le
 * premier est encore en suspens (FedaPay a pu envoyer l'argent sans que la
 * reponse arrive).
 *
 * C'est la QUELE entree de `payoutsEnAttente` qui porte la cle
 * (`idempotencyKey`) : pas besoin de relire l'historique plafonne a 200.
 */
const clesEnAttenteDePaiement = (userId) => {
  const file = memoryUsers.get(userId)?.wallet?.payoutsEnAttente;
  const cles = new Set();
  for (const entree of Array.isArray(file) ? file : []) {
    if (entree?.idempotencyKey) cles.add(entree.idempotencyKey);
  }
  return cles;
};

/**
 * Cle d'idempotence des retraits : TENUE DANS LE PORTEFEUILLE, comme les gains.
 *
 * Avant, l'index vivait dans une Map separee, donc en RAM pure, et le seul filet
 * restant au-dela de 200 transactions etait le balayage de l'historique — lui
 * meme plafonne a 200 (`wallet-engine.mjs:90`).
 *
 * Consequence : au-dela de 200 transactions, la cle disparaissait des deux
 * cotes. Un rejeu du meme retrait avec la meme cle passait alors le controle, et
 * declenchait un SECOND versement FedaPay, non rattache a rien de rattestable.
 *
 * `winningsKeys` resolvait deja ce probleme pour les gains, avec
 * `hydrateWinningsKeys`. On applique le meme motif plutot que d'inventer.
 */
const getWithdrawalKeys = (userId) => {
  if (!memoryWithdrawalKeys.has(userId)) {
    // Reconstruction depuis le portefeuille : c'est la source de verite, elle
    // survit a un redemarrage.
    const stocke = memoryUsers.get(userId)?.wallet?.withdrawalKeys;
    memoryWithdrawalKeys.set(userId, new Set(Array.isArray(stocke) ? stocke : []));
    // Le nombre de joueurs suivis est borne : le registre est un CACHE
    // devant le portefeuille, pas la source de verite. Une entree evincee
    // est relue a la demande (ligne ci-dessus).
    evicterJoueurRegistre(memoryWithdrawalKeys, userId);
  }
  return memoryWithdrawalKeys.get(userId);
};

/** Reporte l'index memoire dans le portefeuille, pour qu'il soit persiste. */
const syncWithdrawalKeys = (userId, set) => {
  const user = memoryUsers.get(userId);
  if (!user?.wallet) return;
  user.wallet.withdrawalKeys = Array.from(set);
};

/**
 * La cle a-t-elle deja servi pour un retrait NON rate (donc rejouable) ?
 *
 * Trois cas la rendent INACTIVE, et chacun existe pour une raison :
 *
 * 1. La cle n'a jamais servi.
 * 2. Le retrait est marque `payoutStatus: 'failed'` — son pass a ete rembourse.
 * 3. Un REMBOURSEMENT existe pour cette cle (3e cas, ajoute ici).
 *
 * Le 3e cas corrige une cle definitivement brulee. `forgetWithdrawalKey` etait
 * appele DANS le `try` du tag : si `tagWalletTransaction` echouait, la fonction
 * n'etait jamais atteinte, donc la cle restait en memoire ET la transaction
 * restait non marquee 'failed' — le garde historique la retrouvait aussi. Le
 * joueur ne pouvait plus JAMAIS retirer avec cette cle, alors que son argent
 * lui avait ete rendu. Bloque a vie sur une erreur d'ecriture interne.
 *
 * Le remboursement porte `metadata.idempotencyKey` et `type: 'refund'` : c'est
 * donc une preuve durable que l'intention a ete honoree, independamment du
 * tag. On se fonde donc dessus plutot que sur une ecriture de plus.
 */
export const hasActiveWithdrawalKey = (userId, key, transactions = []) => {
  const liste = Array.isArray(transactions) ? transactions : [];
  const rembourse = liste.some(
    (tx) => tx?.metadata?.idempotencyKey === key && tx?.type === 'refund',
  );
  if (rembourse) return false;

  const active = getWithdrawalKeys(userId).has(key);
  const inHistory = liste.some((tx) => tx?.metadata?.idempotencyKey === key
    && tx.type === 'withdraw'
    && tx.metadata?.payoutStatus !== 'failed');
  // La file des paiements EN ATTENTE est la source DURABLE de cette cle : elle
  // n'est pas tronquee (contrairement a l'historique, plafonne a 200, et au
  // champ `withdrawalKeys`, plafonne a 500). C'est donc elle qui fait foi
  // quand l'index memoire a oublie une cle.
  const inPaiementsEnAttente = clesEnAttenteDePaiement(userId).has(key);
  return active || inHistory || inPaiementsEnAttente;
};

/** Enregistre une cle au moment du debit. */
export const trackWithdrawalKey = (userId, key) => {
  if (!key) return;
  const set = getWithdrawalKeys(userId);
  // Garde-fou memoire : un joueur tres actif ne doit pas faire croitre l'index
  // indefiniment. On repart de la valeur recente, pas de l'historique infini.
  //
  // PIEGE : on n'evince PAS une cle dont le PAIEMENT EST EN ATTENTE. Cette
  // cle-la est celle qui empeche un rejeu de declencher un SECOND transfert
  // Mobile Money pendant que le premier est en suspens (FedaPay a pu envoyer
  // l'argent sans que la reponse arrive). L'evicer pour gagner de la place
  // rouvrirait exactement la fenetre que l'index existe pour fermer.
  //
  // Consequence : un joueur ne peut pas avoir plus de
  // `MAX_TRACKED_WITHDRAWAL_KEYS` retraits EN ATTENTE. C'est le prix de la
  // securite, et il est borne : le nombre de retraits simultanement en
  // suspens est limite par le taux de succes de FedaPay, pas par le joueur.
  if (set.size >= MAX_TRACKED_WITHDRAWAL_KEYS) {
    const enAttente = clesEnAttenteDePaiement(userId);
    for (const candidat of set) {
      if (enAttente.has(candidat)) continue;
      set.delete(candidat);
      break;
    }
  }
  set.add(key);
  // Reporte dans le portefeuille. La persistance se fait avec l'ecriture
  // suivante du debit : aucune requete de plus, et la cle ne peut pas etre
  // persistee sans que le debit le soit — donc jamais de cle orpheline.
  syncWithdrawalKeys(userId, set);
};

/** Retire une cle : le payout a echoue et le joueur a ete rembourse. */
/**
 * Identifiants des comptes charges, pour les balayages periodiques.
 *
 * Le registre est prive ; sans cet accesseur, un cron ne peut pas relire les
 * portefeuilles sans dependre d une collection d etat qui ne contient que les
 * matchs, ligues et tournois.
 */
export const listUserIds = () => Array.from(memoryUsers.keys());

export const forgetWithdrawalKey = (userId, key) => {
  if (!key) return;
  memoryWithdrawalKeys.get(userId)?.delete(key);
  syncWithdrawalKeys(userId, memoryWithdrawalKeys.get(userId));
};

/**
 * Tailles des registres d'idempotence, et crochets de test.
 *
 * Le registre est un CACHE devant le portefeuille : une entree peut
 * disparaitre du cache sans qu'aucune cle ne soit perdue (elle est relue
 * depuis `wallet.withdrawalKeys` / `wallet.winningsKeys`). `evictAll` permet
 * au test de reproduire ce cas — le plus defavorable — sans dependre du
 * plafond (5 000 joueurs a creer pour le atteindre).
 */
export const getIdempotencyRegistrySizesForTests = () => ({
  withdrawalUsers: memoryWithdrawalKeys.size,
  winningsUsers: memoryWinningsKeys.size,
  maxUsers: MAX_TRACKED_KEY_USERS,
  maxKeysPerUser: MAX_TRACKED_WITHDRAWAL_KEYS,
  evictAll: () => {
    memoryWithdrawalKeys.clear();
    memoryWinningsKeys.clear();
  },
});

/** Reconstruit l'index depuis les portefeuilles charges (apres redemarrage). */
export const hydrateWithdrawalKeys = () => {
  memoryWithdrawalKeys.clear();
  for (const [userId, user] of memoryUsers.entries()) {
    // SOURCE DE VERITE : le champ dedie du portefeuille. Il n'est pas plafonne
    // par l'activite du joueur, contrairement a l'historique.
    const stockes = user?.wallet?.withdrawalKeys;
    const set = new Set(Array.isArray(stockes) ? stockes : []);
    memoryWithdrawalKeys.set(userId, set);

    // Repli pour les portefeuilles enregistres avant l existence de ce champ :
    // seules les transactions encore visibles dans la fenetre de 200. C'est un
    // filet PARTIEL — assume comme tel plutot que presente comme complet.
    const txs = user?.wallet?.transactions;
    if (!Array.isArray(txs)) continue;
    for (const tx of txs) {
      if (tx?.type !== 'withdraw') continue;
      const key = tx.metadata?.idempotencyKey;
      if (!key || tx.metadata?.payoutStatus === 'failed') continue;
      set.add(key);
    }
  }
};

// ─── Idempotence des gains ──────────────────────────────────────────────────
//
// Meme probleme que les retraits, meme parade.
//
// La garde d'idempotence de `releaseWalletWinnings` lisait l'historique du
// portefeuille. Or cet historique est plafonne a 200 entrees : au-dela, la
// cle disparaissait et la garde redevient inopérante — c'est-a-dire qu'un
// joueur tres actif pouvait se voir recrediter un gain deja verse.
//
// Le projet avait identifie ce piege pour les retraits sans l'appliquer aux
// gains : deux files d'attente pour le meme risque. On les reunit ici.
//
// Unlike `forgetWithdrawalKey`, il n'y a PAS de retrait de cle : un gain verse
// est defini. Aucune key expire, donc l'index est borne par construction (un
// gain par competition et par type).
//
// LIMITE A CONNAITRE, bornee par un test dans `winnings-key-index.test.mjs` :
// l'index est en MEMOIRE, et `hydrateWinningsKeys` le reconstruit depuis
// l'historique des portefeuilles — lui-meme plafonne a 200 entrees. Un gain
// sorti de cette fenetre est donc inconnu apres un redemarrage.
//
// Concretement : la protection tient sans reserve PENDANT la vie du processus,
// ce qui couvre le double versement reel. Elle ne couvre pas « plus de 200
// transactions PUIS redemarrage PUIS rejeu du reglement ». La parade durable
// serait une colonne dediee en base ; elle n'est pas madee ici.
const memoryWinningsKeys = new Map(); // userId -> Set<idempotencyKey>
const MAX_TRACKED_WINNINGS_KEYS = 500;
const WINNINGS_TX_TYPES = new Set(['prize_win', 'arbitration_fee']);

const getWinningsKeys = (userId) => {
  if (!memoryWinningsKeys.has(userId)) {
    // Reconstruction depuis le portefeuille : c'est la source de verite.
    // SANS cette reconstruction, une entree evincee du cache repartirait
    // d'un Set VIDE : le gain serait recreditable. C'est l'equivalent du
    // `hydrateWinningsKeys` pour un joueur precis.
    const stocke = memoryUsers.get(userId)?.wallet?.winningsKeys;
    memoryWinningsKeys.set(userId, new Set(Array.isArray(stocke) ? stocke : []));
    // Nombre de joueurs suivis borne (cf. `MAX_TRACKED_KEY_USERS`).
    evicterJoueurRegistre(memoryWinningsKeys, userId);
  }
  return memoryWinningsKeys.get(userId);
};

/**
 * Un gain de cette cle a-t-il deja ete verse a ce joueur ?
 *
 * La source de verite est `wallet.winningsKeys`, qui vit dans le payload du
 * compte : il survit a un redemarrage et n'est pas plafonne comme
 * l'historique. L'historique n'est consulte qu'en repli, pour un portefeuille
 * enregistre avant que ce champ existe.
 */
export const hasSettledWinningsKey = (userId, key, wallet = {}) => {
  if (!key) return false;
  if (Array.isArray(wallet?.winningsKeys) && wallet.winningsKeys.includes(key)) return true;
  const inIndex = getWinningsKeys(userId).has(key);
  const inHistory = (Array.isArray(wallet?.transactions) ? wallet.transactions : [])
    .some((tx) => tx?.status === 'completed'
      && WINNINGS_TX_TYPES.has(tx?.type)
      && `${tx.type}:${tx.matchId}` === key);
  return inIndex || inHistory;
};

/** Enregistre une cle au moment du credit. */
export const trackWinningsKey = (userId, key) => {
  if (!key) return;
  const set = getWinningsKeys(userId);
  if (set.size >= MAX_TRACKED_WINNINGS_KEYS) {
    set.delete(set.values().next().value);
  }
  set.add(key);
};

/**
 * Retire une cle de l'index des gains.
 *
 * Contrepartie de `trackWinningsKey`, pour le cas ou l'ecriture ECHOUE.
 * Sans elle, l index garde une cle pour un versement qui n a jamais eu lieu :
 * la reprise croyait avoir verse, la dette se closait, et le pass restait
 * bloque. Le joueur perdait sa prime ET son argent.
 *
 * @param {string} userId
 * @param {string} key
 */
export const untrackWinningsKey = (userId, key) => {
  if (!key) return;
  getWinningsKeys(userId).delete(key);
};

/** Reconstruit l'index des gains depuis les portefeuilles charges. */
export const hydrateWinningsKeys = () => {
  memoryWinningsKeys.clear();
  for (const [userId, user] of memoryUsers.entries()) {
    const winningsKeys = user?.wallet?.winningsKeys;
    if (Array.isArray(winningsKeys)) {
      for (const key of winningsKeys) trackWinningsKey(userId, key);
    }
    // Repli pour les portefeuilles enregistres avant l existence de ce champ :
    // seules les transactions encore visibles dans la fenetre de 200.
    const txs = user?.wallet?.transactions;
    if (!Array.isArray(txs)) continue;
    for (const tx of txs) {
      if (!WINNINGS_TX_TYPES.has(tx?.type) || tx?.status !== 'completed') continue;
      trackWinningsKey(userId, `${tx.type}:${tx.matchId}`);
    }
  }
};

/**
 * Merge metadata into an existing wallet transaction and persist (memory + Supabase).
 * Used to tag a withdraw with payoutId/payoutStatus AFTER the FedaPay payout succeeds.
 * @param {string} userId - ID of the user
 * @param {string} txId - Transaction ID to tag
 * @param {Object} patch - Metadata fields to merge
 * @returns {Promise<boolean>} true if the transaction was found and tagged
 */
export const tagWalletTransaction = async (userId, txId, patch) => {
    // `txId` peut etre absent : un retrait sorti de la fenetre de 200 doit
    // pouvoir etre resolu quand meme. C est la FILE qui porte alors la preuve.
    if (!patch || typeof patch !== 'object') return false;
    if (!txId && !patch.payoutId) return false;
    let tagged = false;
    await updateUserAccount(userId, (user) => {
      const txs = user.wallet?.transactions;
      if (!Array.isArray(txs)) return user;
      const tx = txs.find((t) => t?.id === txId);
      if (tx) {
        tx.metadata = { ...(tx.metadata || {}), ...patch };
        // `payoutStatus: 'failed'` doit REFLETER l'echec dans le statut affiche.
        // Sans cela, un retrait que FedaPay a refuse restait `completed` avec une
        // coche verte dans l'historique : le joueur lisait des retraits reussis
        // qui n avaient jamais eu lieu, a cote du remboursement qui traisait la
        // realite. Le `status` est la seule information que l'UI lit.
        if (patch.status && typeof patch.status === 'string') {
          tx.status = patch.status;
        }
        tagged = true;
      }
      // ─── File de reconciliation ─────────────────────────────────────────
      // L'historique est plafonne a 200 entrees. Un retrait marque
      // `pending_review` qui en sortait n'etait PLUS JAMAIS relu : son payout
      // restait « peut-etre parti » indefiniment, donc l'argent du joueur
      // restait retenu, sans log et sans alerte — `stillPending` ne le comptait
      // meme plus, puisque le balayage ne le voyait plus.
      //
      // Cette liste vit dans le portefeuille, donc dans le payload en base, et
      // n'est pas bornee par l'activite du joueur. Elle porte ce qu'il faut pour
      // resolver SANS la transaction : le retrait peut avoir disparu.
      const file = Array.isArray(user.wallet?.payoutsEnAttente) ? user.wallet.payoutsEnAttente : [];
      const statutResultant = patch.payoutStatus || tx?.metadata?.payoutStatus;
      if (statutResultant === 'pending_review') {
        const payoutId = patch.payoutId || tx?.metadata?.payoutId;
        if (payoutId && !file.some((p) => p?.payoutId === payoutId)) {
          file.push({
            payoutId,
            txId,
            idempotencyKey: tx?.metadata?.idempotencyKey || patch.idempotencyKey || null,
            since: getNow(),
          });
        }
        // Attache la file au portefeuille au cas ou elle n'existait pas encore :
        // le `push` ci-dessus ne mute qu'une liste LOCALE dans ce cas.
        if (user.wallet) user.wallet.payoutsEnAttente = file;
      } else if (statutResultant) {
        // Resolu : la dette sort de la file. Sans ce retrait, elle y resterait
        // pour toujours, et chaque balayage reinterrogerait FedaPay.
        // NB: `file` reference le tableau ORIGINE — reassigner ce dernier apres
        // le filtre annulerait le filtre (la dette ne sortirait jamais).
        const payoutId = patch.payoutId || tx?.metadata?.payoutId;
        if (user.wallet) {
          user.wallet.payoutsEnAttente = payoutId
            ? file.filter((p) => p?.payoutId !== payoutId)
            : file;
        }
      }
      // ─── Registre du cumul journalier ───────────────────────────────────
      // P4 C2 (audit-3) : un retrait REFUSE (et rembourse) ne doit plus peser
      // sur le plafond des 24 h. Le cumul vit dans `retraitCumul` — le
      // registre dedie, non plafonne — dont l'entree de ce `txId` sort ici,
      // MEME quand la transaction elle-meme est deja sortie de la fenetre de
      // 200 : c'est justement le cas que l'historique ne sait plus raconter.
      // Le registre ne contient que des txIds de retraits (pose par
      // `withdrawFromWallet`) : un filtrage par txId ne peut rien rater.
      if (patch.status === 'failed' || patch.payoutStatus === 'failed') {
        if (user.wallet && Array.isArray(user.wallet.retraitCumul) && user.wallet.retraitCumul.length > 0) {
          user.wallet.retraitCumul = user.wallet.retraitCumul.filter((e) => e?.txId !== txId);
        }
      }
      return user;
    });
    return tagged;
  };

/**
 * Create a new user account. Mutex-protected to ensure uniqueness checks are atomic.
 * @param {object} payload - Registration data including password, pseudo, email, phone, gameId
 * @returns {Promise<object>} Sanitized created user payload
 */
export const createUserAccount = async (payload) => await insertUser(payload);

/**
 * Authenticate a user by pseudo, email, or phone + password.
 * @param {object} params - { identifier: string, password: string }
 * @returns {Promise<object>} Sanitized user payload on success
 * @throws {Error} INVALID_CREDENTIALS if identifier or password is wrong
 */
export const authenticateUserAccount = async ({ identifier, password }) => {
  const trimmed = identifier.trim();
  const pk = normalizePseudoKey(trimmed);
  const ek = normalizeEmailKey(trimmed);
  const phk = normalizePhoneKey(trimmed);

  // La cle de verrouillage est l IDENTITE RESOLUE, plus `pk || ek || phk`.
  //
  // `normalizePseudoKey` ne conserve QUE la casse et les espaces : la
  // ponctuation y reste. `pk` etait donc toujours vrai, et la cle de
  // verrouillage prenait toujours la forme de l'identifiant saisi. Or quatre
  // facons d'ecrire le meme telephone donnaient quatre cles differentes pour
  // un seul compte :
  //   +2290165240654 / +229 01 65 24 06 54 / 2290165240654 / +229-01-65...
  // Le compteur d'echecs repartait de zero a chaque variation de format, et le
  // verrou de 5 tentatives ne bloquait plus rien.
  //
  // On resout donc le compte d'abord, et on verrouille sur son identifiant :
  // la cle devient independante du format saisi.
  const hash = memoryPasswordHashes.get(pk) || memoryPasswordHashes.get(ek) || memoryPasswordHashes.get(phk);

  // ─── Cout constant : l existence d'un compte ne doit pas se lire au chrono ───
  //
  // Avant, `if (!hash) throw` partait AVANT toute derivation. Un compte
  // inexistant repondait instantanement, un compte existant payait scrypt puis
  // un aller-retour Supabase. L'ecart se mesurait : la page de connexion
  // devenait un oracle d'enumeration, utilisable pour lister les pseudos et
  // les emails inscrits.
  //
  // On paie donc TOUJOURS le meme travail avant de decider :
  //   - scrypt, contre le vrai hash ou contre une empreinte factice ;
  //   - la lecture du compteur d'echecs, avec une cle factice si besoin.
  //
  // C'est la parade classique : on ne rend pas l'information inaccessible, on
  // rend les deux branches indiscernables.
  const compteExiste = Boolean(hash);
  const [userId, passwordHash] = hash || [null, DUMMY_PASSWORD_HASH];

  const motDePasseValide = await verifyPassword(password, passwordHash);
  const attempt = await readLoginAttempt(compteExiste ? userId : DUMMY_LOGIN_KEY);

  // L'echec est rendu APRES le travail, jamais avant.
  if (!compteExiste) {
    throw makeError('INVALID_CREDENTIALS', 'Identifiants invalides.');
  }

  const lookupKey = userId;

  // Verrouillage de compte : lu en base pour survivre a un redemarrage.
  if (attempt?.lockedUntil && Date.now() < attempt.lockedUntil) {
    throw makeError('ACCOUNT_LOCKED', 'Compte temporairement bloqué. Réessayez dans 15 minutes.');
  }

  if (!motDePasseValide) {
    // Echec note : on persiste aussitot. Perdre ce compteur, c'est rendre le
    // verrouillage decoratif.
    const newCount = (attempt?.count || 0) + 1;
    const next = newCount >= MAX_LOGIN_ATTEMPTS
      ? { count: 0, lockedUntil: Date.now() + LOCKOUT_DURATION_MS }
      : { count: newCount, lockedUntil: null };
    loginAttempts.set(lookupKey, next);
    writeLoginAttempt(lookupKey, next);
    throw makeError('INVALID_CREDENTIALS', 'Identifiants invalides.');
  }

  // Connexion reussie : le compteur retombe a zero.
  clearLoginAttempt(lookupKey);

  const user = memoryUsers.get(userId);
  if (!user) throw makeError('INVALID_CREDENTIALS', 'Identifiants invalides.');
  if (user.isActive === false) {
    throw makeError('ACCOUNT_NOT_ACTIVATED', 'Activez votre compte via le code envoyé par email.');
  }

  return sanitizeUserPayload(user);
};

// Password hash lookup: identifier -> [userId, hash]
const memoryPasswordHashes = new Map();
const MAX_LOGIN_ATTEMPTS = 5;

//Empreinte et cle factices, pour que le chemin « compte inexistant » paie
// exactement le meme travail que le chemin « compte existant ».
const DUMMY_PASSWORD_HASH = `${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(64).toString('hex')}`;
const DUMMY_LOGIN_KEY = '__absent__';
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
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

const probeLoginAttemptsTable = async () => {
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
export { getCronLeaseHealth };

/** Lit l etat de verrouillage, en memoire d abord puis en base. */
const readLoginAttempt = async (lookupKey) => {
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
const writeLoginAttempt = (lookupKey, attempt) => {
  sbFire('writeLoginAttempt', () => sbUpsert('login_attempts', {
    id: hashLockoutKey(lookupKey),
    count: attempt.count,
    locked_until: attempt.lockedUntil ? new Date(attempt.lockedUntil).toISOString() : null,
    updated_at: getNow(),
  }));
};

const clearLoginAttempt = (lookupKey) => {
  loginAttempts.delete(lookupKey);
  sbFire('clearLoginAttempt', () => sbDelete('login_attempts', { id: hashLockoutKey(lookupKey) }));
};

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
const purgeStaleLoginAttempts = async () => {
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

const storePasswordHash = (userId, passwordHash, pseudo, email, phone) => {
  memoryPasswordHashes.set(userId, [userId, passwordHash]);
  if (pseudo) memoryPasswordHashes.set(normalizePseudoKey(pseudo), [userId, passwordHash]);
  if (email) memoryPasswordHashes.set(normalizeEmailKey(email), [userId, passwordHash]);
  if (phone) memoryPasswordHashes.set(normalizePhoneKey(phone), [userId, passwordHash]);
};

export const updatePasswordHash = async (userId, newHash) => {
  const user = memoryUsers.get(userId);
  if (!user) return;
  // Clear old hash entries
  memoryPasswordHashes.delete(userId);
  if (user.pseudo) memoryPasswordHashes.delete(normalizePseudoKey(user.pseudo));
  if (user.email) memoryPasswordHashes.delete(normalizeEmailKey(user.email));
  if (user.phone) memoryPasswordHashes.delete(normalizePhoneKey(user.phone));
  // Store new hash
  storePasswordHash(userId, newHash, user.pseudo, user.email, user.phone);
// Persist to Supabase
        //
        // Le rejeu est explicite, et sa SEMANTIQUE est le point : on ne
        // réecrit pas `payload: user`, qui est notre copie — périmée par
        // construction, c'est justement ce que le conflit signale. On repart du
        // payload fraichement relu et on n'y applique QUE l'intention de cette
        // opération : le nouveau hash.
        //
        // Sans cela, un conflit suffisait à perdre le changement de mot de
        // passe. L'utilisateur reçoit « mot de passe modifié », croit être
        // protégé, et l'ancien hash reste valide en base — jusqu'au prochain
        // redémarrage du serveur, où le mot de passe d'avant redevient le
        // bon. C'est le pire scénario possible : l'utilisateur a fait la
        // bonne gesture et la protection n'a jamais existé.
        const ecritMotDePasse = await ecrireUserRow(userId, {
          pseudo_key: normalizePseudoKey(user.pseudo),
          email_key: normalizeEmailKey(user.email),
          phone_key: normalizePhoneKey(user.phone),
          game_id_key: normalizeGameIdKey(user.gameId),
          role: user.role,
          password_hash: newHash,
          payload: user,
          created_at: user.dateJoined,
          updated_at: getNow(),
        }, (frais) => ({
          pseudo_key: normalizePseudoKey(frais.pseudo ?? user.pseudo),
          email_key: normalizeEmailKey(frais.email ?? user.email),
          phone_key: normalizePhoneKey(frais.phone ?? user.phone),
          game_id_key: normalizeGameIdKey(frais.gameId ?? user.gameId),
          role: frais.role ?? user.role,
          password_hash: newHash,
          payload: frais,
          created_at: frais.dateJoined ?? user.dateJoined,
          updated_at: getNow(),
        }));
        if (ecritMotDePasse !== OCC_OK) {
          // On ne remet PAS l ancien hash en memoire : l utilisateur vient de
          // changer de mot de passe, et la revoquer serait pire que le conflit.
          // Mais on ne pretend surtout pas que c est passe : le client doit
          // l'apprendre, sinon il croit a tort etre protege.
          log.error('Changement de mot de passe non écrit (conflit ou échec)', {
            userId, resultat: ecritMotDePasse,
          });
          throw makeError(
            'SERVER_BUSY',
            'Mot de passe modifie mais non enregistré. Réessaie dans un instant.',
          );
        }
};

// ─── Account Activation Codes ─────────────────────────────────────────────────
const memoryActivationCodes = new Map(); // email -> { code, expiresAt, userId, attempts }
const ACTIVATION_CODE_MAX_LENGTH = 8;
const ACTIVATION_CODE_MAX_ATTEMPTS = 5;
const ACTIVATION_CODE_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Generate an 8-digit activation code for email verification (15-minute TTL).
 * @param {string} email - Email address to associate with the code
 * @param {string} userId - User UUID to activate on verification
 * @returns {string} The generated numeric code
 */
export const generateActivationCode = (email, userId) => {
  const max = Math.pow(10, ACTIVATION_CODE_MAX_LENGTH);
  const code = crypto.randomInt(0, max).toString().padStart(ACTIVATION_CODE_MAX_LENGTH, '0');
  const expiresAt = new Date(Date.now() + ACTIVATION_CODE_EXPIRY_MS).toISOString();
  memoryActivationCodes.set(email, { code, expiresAt, userId, attempts: 0 });
  return code;
};

/**
 * Verify an activation code using timing-safe comparison.
 * Max 5 attempts before the code is invalidated.
 * @param {string} email - Email the code was sent to
 * @param {string} code - The code entered by the user
 * @returns {{ valid: boolean, userId?: string, error?: string }}
 */
export const verifyActivationCode = (email, code) => {
  const record = memoryActivationCodes.get(email);
  if (!record) return { valid: false, error: 'Code invalide ou expiré.' };

  const expected = Buffer.from(record.code, 'utf-8');
  const actual = Buffer.from(code, 'utf-8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    record.attempts = (record.attempts || 0) + 1;
    if (record.attempts >= ACTIVATION_CODE_MAX_ATTEMPTS) {
      memoryActivationCodes.delete(email);
      return { valid: false, error: 'Trop de tentatives. Demande un nouveau code.' };
    }
    return { valid: false, error: 'Code incorrect.' };
  }

  if (new Date(record.expiresAt) < new Date()) {
    memoryActivationCodes.delete(email);
    return { valid: false, error: 'Code expiré.' };
  }

  // Atomic: delete immediately after successful verification
  memoryActivationCodes.delete(email);
  return { valid: true, userId: record.userId };
};

export const cleanupExpiredActivationCodes = () => {
  const now = new Date();
  for (const [email, record] of memoryActivationCodes) {
    if (new Date(record.expiresAt) < now) {
      memoryActivationCodes.delete(email);
    }
  }
};

// ─── Auth Recovery (resend, email change, password reset) ────────────────────
// NOTE: no email/SMS provider is configured yet (see server/code-delivery.mjs).
// Codes are returned to routes, which expose them only outside production
// (same pattern as register) until a delivery provider is wired.

/**
 * Find a user id from an email address via the O(1) identifier index.
 * @param {string} email
 * @returns {string|null} User UUID or null
 */
export const getUserIdByEmail = (email) => {
  if (!email || typeof email !== 'string') return null;
  const entry = memoryPasswordHashes.get(normalizeEmailKey(email));
  return entry ? entry[0] : null;
};

/**
 * Find a user id from any login identifier (pseudo, email or phone).
 * @param {string} identifier
 * @returns {string|null} User UUID or null
 */
export const getUserIdByIdentifier = (identifier) => {
  if (!identifier || typeof identifier !== 'string') return null;
  const trimmed = identifier.trim();
  const entry =
    memoryPasswordHashes.get(normalizePseudoKey(trimmed)) ||
    memoryPasswordHashes.get(normalizeEmailKey(trimmed)) ||
    memoryPasswordHashes.get(normalizePhoneKey(trimmed));
  return entry ? entry[0] : null;
};

/**
 * Regenerate an activation code for a not-yet-active account.
 * @param {string} email
 * @returns {{ userId: string, code: string }}
 */
export const resendActivationCode = (email) => {
  const userId = getUserIdByEmail(email);
  const user = userId ? memoryUsers.get(userId) : null;
  if (!user) throw makeError('USER_NOT_FOUND', 'Aucun compte rattaché à cet email.');
  if (user.isActive !== false) {
    throw makeError('ACCOUNT_ALREADY_ACTIVE', 'Ce compte est déjà actif. Connecte-toi directement.');
  }
  return { userId, code: generateActivationCode(user.email, userId) };
};

/**
 * Move a not-yet-active account to a corrected email address and issue a fresh code.
 * @param {string} oldEmail - Currently registered email
 * @param {string} newEmail - Corrected email address
 * @param {string} password - Current account password (proof of possession)
 * @returns {Promise<{ userId: string, code: string }>}
 */
export const changeActivationEmail = async (oldEmail, newEmail, password) => {
  if (!newEmail || typeof newEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    throw makeError('INVALID_EMAIL', 'Adresse email invalide.');
  }
  const userId = getUserIdByEmail(oldEmail);
  const user = userId ? memoryUsers.get(userId) : null;
  if (!user) throw makeError('USER_NOT_FOUND', 'Aucun compte rattaché à cet email.');
  if (user.isActive !== false) {
    throw makeError('ACCOUNT_ALREADY_ACTIVE', 'Ce compte est déjà actif. Modifie ton email depuis les paramètres.');
  }
  const newKey = normalizeEmailKey(newEmail);
  // A-3 (audit-5) : preuve de possession. L'ancien email n'est pas un
  // secret : seul le mot de passe prouve que c'est bien le proprietaire qui
  // reoriente son compte. Sans ce garde, quiconque connaissait un ancien
  // email de compte inactif pouvait capter le code d'activation sur un email
  // a lui (activation sans mot de passe) puis finir par un reset via
  // forgot-password : detournement de compte residuel.
  // La forme est verifiee avant verifyUserPassword : un password hors type
  // levait un TypeError de la lib de hachage (bruit 500) au lieu d'un refus
  // metier.
  if (typeof password !== 'string' || password === '' || !(await verifyUserPassword(userId, password))) {
    throw makeError('WRONG_PASSWORD', 'Mot de passe actuel incorrect.');
  }
  const takenBy = memoryPasswordHashes.get(newKey);
  if (takenBy && takenBy[0] !== userId) {
    throw makeError('DUPLICATE_EMAIL', 'Cet email est déjà rattaché à un compte ZOYD.');
  }
  return withUserMutex(userId, async () => {
    const current = memoryUsers.get(userId);
    if (!current) throw makeError('USER_NOT_FOUND', 'Aucun compte rattaché à cet email.');
    const hashEntry = memoryPasswordHashes.get(userId);
    const passwordHash = hashEntry ? hashEntry[1] : '';
    memoryPasswordHashes.delete(normalizeEmailKey(current.email));
    current.email = newEmail.trim();
    if (passwordHash) storePasswordHash(userId, passwordHash, current.pseudo, current.email, current.phone);
    memoryActivationCodes.delete(oldEmail);
    const code = generateActivationCode(current.email, userId);
    // P2 C1 (audit-3) : `password_hash` omet du patch — la colonne appartient
    // a updatePasswordHash seul (voir le commentaire de updateUserAccount).
    const ecritActivation = await ecrireUserRow(userId, {
          pseudo_key: normalizePseudoKey(current.pseudo),
          email_key: normalizeEmailKey(current.email),
          phone_key: normalizePhoneKey(current.phone),
          game_id_key: normalizeGameIdKey(current.gameId),
          role: current.role,
          payload: current,
          updated_at: getNow(),
        }, (frais) => {
          // On reapplique l'INTENTION - le nouvel email - sur l'etat frais, et
          // surtout on REVALIDE le predicat qui l'autorisait.
          //
          // Le garde `isActive !== false` portait sur notre copie, perimee par
          // construction : c'est precisement ce que le conflit signale. Si
          // l'autre instance a active le compte entre-temps, changer son email
          // n'a plus de sens : le joueur s'identifie desormais par cet email,
          // et le modifier lui retirerait l'acces a son propre compte.
          if (frais?.isActive !== false) {
            throw makeError(
              'ACCOUNT_ALREADY_ACTIVE',
              'Ce compte vient d’être activé. Modifie ton email depuis les paramètres.',
            );
          }
          const rafraichi = { ...frais, email: newEmail.trim() };
          memoryUsers.set(userId, rafraichi);
          return {
            pseudo_key: normalizePseudoKey(rafraichi.pseudo),
            email_key: normalizeEmailKey(rafraichi.email),
            phone_key: normalizePhoneKey(rafraichi.phone),
            game_id_key: normalizeGameIdKey(rafraichi.gameId),
            role: rafraichi.role,
            payload: rafraichi,
            updated_at: getNow(),
          };
        });
        if (ecritActivation !== OCC_OK) {
          log.error('Changement d email d activation non écrit (conflit ou échec)', {
            userId, resultat: ecritActivation,
          });
          // Le code vient d etre emis ET l'ancien email detruit en memoire.
          // Rendre un succes laisserait un joueur sans aucun moyen de finir son
          // inscription, et sans le moindre signe que cela a echoue.
          throw makeError('SERVER_BUSY', 'Changement d email non enregistré. Réessaie dans un instant.');
        }
    return { userId, code };
  });
};

// ─── Password Reset Codes ─────────────────────────────────────────────────────
const memoryPasswordResetCodes = new Map(); // userId -> { code, expiresAt, attempts }
const PASSWORD_RESET_CODE_LENGTH = 8;
const PASSWORD_RESET_MAX_ATTEMPTS = 5;
const PASSWORD_RESET_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

const isStrongPassword = (password) =>
  typeof password === 'string' &&
  password.length >= 8 &&
  /[A-Z]/.test(password) &&
  /[0-9]/.test(password) &&
  /[^A-Za-z0-9]/.test(password);

export const assertStrongPassword = (password) => {
  if (!isStrongPassword(password)) {
    throw makeError(
      'WEAK_PASSWORD',
      'Le mot de passe doit faire au moins 8 caracteres avec une majuscule, un chiffre et un caractere special.'
    );
  }
};

/**
 * Issue a password-reset code for an identifier. Never reveals whether the
 * account exists — routes always answer 200.
 * @param {string} identifier - Pseudo, email or phone
 * @returns {{ found: boolean, userId?: string, code?: string }}
 */
export const requestPasswordReset = (identifier) => {
  const userId = getUserIdByIdentifier(identifier);
  if (!userId || !memoryUsers.get(userId)) return { found: false };
  const max = Math.pow(10, PASSWORD_RESET_CODE_LENGTH);
  const code = crypto.randomInt(0, max).toString().padStart(PASSWORD_RESET_CODE_LENGTH, '0');
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_EXPIRY_MS).toISOString();
  memoryPasswordResetCodes.set(userId, { code, expiresAt, attempts: 0 });
  return { found: true, userId, code };
};

/**
 * Verify a reset code and set a new password, revoking all sessions.
 * Uses the same generic error for unknown account / bad / expired code
 * so identifiers cannot be enumerated.
 * @param {string} identifier - Pseudo, email or phone
 * @param {string} code - 8-digit code
 * @param {string} newPassword - Must match registration strength rules
 * @returns {Promise<{ userId: string }>}
 */
export const resetPasswordWithCode = async (identifier, code, newPassword) => {
  const generic = () => makeError('RESET_FAILED', 'Code invalide ou expiré. Demande un nouveau code.');
  const userId = getUserIdByIdentifier(identifier);
  const record = userId ? memoryPasswordResetCodes.get(userId) : null;
  if (!userId || !record) throw generic();
  const expected = Buffer.from(record.code, 'utf-8');
  const actual = Buffer.from(String(code || ''), 'utf-8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    record.attempts = (record.attempts || 0) + 1;
    if (record.attempts >= PASSWORD_RESET_MAX_ATTEMPTS) memoryPasswordResetCodes.delete(userId);
    throw generic();
  }
  if (new Date(record.expiresAt) < new Date()) {
    memoryPasswordResetCodes.delete(userId);
    throw generic();
  }
  assertStrongPassword(newPassword);
  const newHash = await hashPassword(newPassword);
  await updatePasswordHash(userId, newHash);
  memoryPasswordResetCodes.delete(userId);
  revokeAuthSessionsForUser(userId);
  deleteRealtimeSessionsForUser(userId);
  return { userId };
};

/**
 * Revoke every auth (REST) session of a user, in memory and Supabase.
 * @param {string} userId
 */
export const revokeAuthSessionsForUser = (userId) => {
  if (!userId) return;
  const hashes = [];
  for (const [tokenHash, record] of memoryAuthSessions) {
    if (record?.userId === userId) hashes.push(tokenHash);
  }
  for (const tokenHash of hashes) {
    // `pendingToken` garde le successeur en clair : il doit disparaitre avec la
    // session, sinon une rotation en vol pourrait le republier.
    delete memoryAuthSessions.get(tokenHash)?.pendingToken;
    memoryAuthSessions.delete(tokenHash);
  }
  // La requete porte sur TOUTES les sessions du joueur, filles comprises (une
  // rotation cree une ligne distincte pour la meme personne).
  sbFire('revokeAuthSessionsForUser', () => sbDelete('auth_sessions', { user_id: userId }));
};

/**
 * Permanently delete a user's own account (closure / right to erasure).
 * Removes the user row, sessions, push subscriptions, social graph,
 * notifications and chat reads; anonymizes own chat messages
 * ("Joueur supprimé"). Match/tournament history snapshots are kept
 * without the profile (tournament records). Any remaining balance is
 * forfeited — the caller must confirm (confirmForfeit).
 * Admin accounts cannot self-delete.
 * @param {string} userId
 * @returns {Promise<{ userId: string, forfeitedCash: number }>}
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
      'Tu as des wagers en cours. Termine ou annule tes matchs avant de supprimer ton compte.'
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
  if (user.email) memoryActivationCodes.delete(normalizeEmailKey(user.email));
  memoryPasswordResetCodes.delete(userId);
  // Verrouillage de connexion : sinon un compte supprime laisse ses lignes de
  // tentatives en base, et son identifiant pourrirait dans `login_attempts`.
  for (const candidate of [user.pseudo, user.email, user.phone]) {
    if (candidate) clearLoginAttempt(normalizePseudoKey(candidate) || normalizeEmailKey(candidate) || normalizePhoneKey(candidate));
  }
  revokeAuthSessionsForUser(userId);
  deleteRealtimeSessionsForUser(userId);
  for (const [endpoint, sub] of memoryPushSubscriptions) {
    if (sub?.userId === userId || sub?.user_id === userId) memoryPushSubscriptions.delete(endpoint);
  }
  for (const [id, fr] of memoryFriendRequests) {
    if (fr.sender_id === userId || fr.target_id === userId) memoryFriendRequests.delete(id);
  }
  for (const pair of [...memoryFriendships]) {
    if (pair.startsWith(`${userId}:`) || pair.endsWith(`:${userId}`)) memoryFriendships.delete(pair);
  }
  memoryFriendshipsByUser.delete(userId);
  for (const [, set] of memoryFriendshipsByUser) set.delete(userId);
  for (const pair of [...memoryUserBlocks]) {
    if (pair.startsWith(`${userId}:`) || pair.endsWith(`:${userId}`)) memoryUserBlocks.delete(pair);
  }
  memoryBlocksByUser.delete(userId);
  for (const [, set] of memoryBlocksByUser) set.delete(userId);
  for (const [id, n] of memoryNotifications) {
    if (n.userId === userId) memoryNotifications.delete(id);
  }
  memoryUnreadByUser.delete(userId);
  for (const key of [...memoryChatReads.keys()]) {
    if (key.endsWith(`:${userId}`)) memoryChatReads.delete(key);
  }
  // Anonymize own chat messages (persisted below, best effort).
  const anonymizedRows = [];
  for (const [chId, msgs] of memoryChatMessages) {
    for (const m of msgs) {
      if (m.senderId === userId) {
        m.senderPseudo = 'Joueur supprimé';
        m.senderAvatar = undefined;
        anonymizedRows.push({ id: m.id, channel_id: chId, payload: m });
      }
    }
  }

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

export const cleanupExpiredPasswordResets = () => {
  const now = new Date();
  for (const [userId, record] of memoryPasswordResetCodes) {
    if (new Date(record.expiresAt) < now) {
      memoryPasswordResetCodes.delete(userId);
    }
  }
};

/**
 * Activate a user account by setting isActive=true and persisting to Supabase.
 * @param {string} userId - User UUID to activate
 * @returns {object} The updated user object
 * @throws {Error} If user not found
 */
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

// ─── Auth Sessions ──────────────────────────────────────────────────────────
//
// Persistance : les sessions sont ecrites dans `auth_sessions` /
// `realtime_sessions` ET rechargees au boot par `loadFromSupabase`. Une seule
// instance est supposee : une session creee apres le boot n'est pas visible
// d'une autre instance avant son redemarrage.
//
// Les tokens ne sont PAS stockes en clair. La colonne `token` contient le
// SHA-256 du token ; les cartes memoire sont donc indexees par empreinte.
// Consequence : un vol de la base (dump, acces anon, sauvegarde) ne donne plus
// aucune session exploitable pendant les 6 h de validite. Consequence
// assumee : les sessions creees avant ce changement (en clair) deviennent
// introuvables — les utilisateurs se reconnectent une fois.
//
// ATTENTION : `realtime_sessions.token` sert de cle etrangere pour le
// realtime ; le charger tel quel en base laisserait un jeton en clair dans le
// stockage, ce qu'on evite ici.
/**
 * Empreinte d'un token de session (SHA-256, hex).
 * @param {string} token
 * @returns {string}
 */
const hashSessionToken = (token) =>
  crypto.createHash('sha256').update(String(token || '')).digest('hex');

/**
 * Duree de vie d'un jeton entre deux rotations (glissante).
 */
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Duree de vie ABSOLUE d'une session, Toutes rotations confondues.
 *
 * `SESSION_TTL_MS` est glissant : chaque rotation repart de +6 h. Un jeton vole
 * utilise en continu obtenait donc une session renouvelee indefiniment — le
 * cookie n expirait que si le client devenait inactif.
 *
 * Ce plafond borne la vie de la session meme si elle ne cesse jamais d etre
 * renouvlee. Il est CALCULE UNE SEULE FOIS a la creation de la famille, puis
 * HERITE par chaque rotation — jamais recalcule depuis `expires_at`, sous peine
 * de le faire avancer de 6 h a chaque rotation.
 *
 * Il est desormais PERSISTE (`absolute_expires_at`). Tant que la migration
 * `supabase/schema.sql` n est pas appliquee, il ne survit pas au redemarrage :
 * une session rechargee repart de 30 jours neuf. `sbLineageSupporte` dit
 * franchement quand c est le cas plutot que de le laisser croire.
 */
const SESSION_ABSOLUTE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Les colonnes de filiation existent-elles en base ?
 *
 * Sonde une fois, puis on memorise. Sans cette detection, ecrire
 * `absolute_expires_at` sur une table qui ne l'a pas fait echouer CHAQUE
 * ecriture de session : les utilisateurs seraient deconnectes a chaque
 * deploiement, silencieusement, puisque `sbUpsert` journalise l'erreur et
 * rend `false` sans lever.
 *
 * `null` = pas encore sonde. Le premier appel sert la sonde.
 */
let sbLineageSupporte = null;
const lineageSupporte = async () => {
  if (sbLineageSupporte !== null) return sbLineageSupporte;
  if (!supabase) { sbLineageSupporte = false; return false; }
  try {
    const { error } = await supabase
      .from('auth_sessions')
      .select('token,absolute_expires_at,supersedes')
      .limit(1);
    sbLineageSupporte = !error;
  } catch {
    sbLineageSupporte = false;
  }
  if (!sbLineageSupporte) {
    log.warn(
      'Colonnes de filiation de session absentes : les sessions resteront en mémoire seule',
      { attendu: 'ALTER TABLE auth_sessions ADD COLUMN absolute_expires_at, supersedes' }
    );
  }
  return sbLineageSupporte;
};

/**
 * @param {number} [absoluteExpiresAt] borne absolue ms de la famille de session
 */
const createTokenRecord = async (type, userId, extra = {}, absoluteDeadline = null) => {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(token);
  const issuedAt = getNow();
  const ttl = type === 'auth' ? SESSION_TTL_MS : 6 * 60 * 60 * 1000;
  const sliding = Date.now() + ttl;
  const expiresAt = new Date(
    absoluteDeadline ? Math.min(sliding, Date.parse(absoluteDeadline)) : sliding
  ).toISOString();
  // `tokenHash` seulement : le token en clair ne doit jamais vivre en memoire
  // (il ne sert plus apres la reponse qui le transmet au client).
  const record = { tokenHash, userId, issuedAt, expiresAt, ...extra };

  if (type === 'auth') {
    // La borne absolue est CALCULEE UNE SEULE FOIS, a la creation, et
    // portee de session en session. La recalculer depuis `expiresAt` a chaque
    // rotation la ferait avancer de 6 h par rotation : ce ne serait plus un
    // plafond, seulement une expiration glissante de plus.
    const absoluteExpiresAt = Date.parse(absoluteDeadline ?? '') || (Date.now() + SESSION_ABSOLUTE_LIFETIME_MS);
    record.absoluteExpiresAt = new Date(absoluteExpiresAt).toISOString();
    evictOldest(memoryAuthSessions, MAX_AUTH_SESSIONS);
    memoryAuthSessions.set(tokenHash, record);
    const ligne = { token: tokenHash, user_id: userId, issued_at: issuedAt, expires_at: expiresAt };
    // La borne absolue part en base avec la session, sinon un redemarrage
    // redistribue 30 jours neuf et le plafond recule de 30 jours par deploiement.
    if (await lineageSupporte()) ligne.absolute_expires_at = record.absoluteExpiresAt;
    await sbUpsert('auth_sessions', ligne);
  } else {
    evictOldest(memoryRealtimeSessions, MAX_REALTIME_SESSIONS);
    memoryRealtimeSessions.set(tokenHash, record);
    await sbUpsert('realtime_sessions', { token: tokenHash, user_id: userId, pseudo: extra.pseudo, role: extra.role, issued_at: issuedAt, expires_at: expiresAt });
  }

  // Le token en clair n'est renvoye qu'ici, a l'appelant qui doit le
  // transmettre au client (cookie httpOnly ou reponse de connexion).
  // `tokenHash` reste interne : il ne doit pas fuiter dans une reponse.
  const { tokenHash: _internalHash, ...publicFields } = record;
  return { ...publicFields, token };
};

const cleanupExpired = (map) => {
  const now = Date.now();
  for (const [tokenHash, session] of map) {
    if (!session.expiresAt) continue;
    if (new Date(session.expiresAt).getTime() <= now) map.delete(tokenHash);
    // Session supplantee par rotation : on la garde le temps que le client
    // recupere le nouveau cookie, puis on la retire (fenetre de grace).
    else if (session.supersededAt && Date.now() - session.supersededAt > ROTATION_GRACE_MS) {
      // Le token successeur en clair ne survit pas a la grace.
      delete session.pendingToken;
      map.delete(tokenHash);
    }
  }
};

/**
 * Fenetre de grace d'une session supplantee.
 *
 * Une rotation ne peut pas supprimer l'ancien token immediatement : la
 * reponse qui porte le nouveau cookie peut arriver apres la requete suivante
 * du client (le navigateur n'a pas encore recu le Set-Cookie). Sans grace, un
 * simple rotation cassait la session — c'est exactement pourquoi la rotation
 * etait desactivee sur le chemin cookie.
 */
const ROTATION_GRACE_MS = 10 * 60 * 1000;

/** Delai au-dela duquel une session est renouvelee. */
const SESSION_ROTATION_MS = 30 * 60 * 1000;

// P9 C6 (audit-3) : ce timer demarrait a l'IMPORT du module — chaque
// import creait un timer vivant, y compris dans les tests qui n'en veulent
// pas. Il demarre maintenant EXPLICITEMENT au lancement du serveur
// (startMemoryCleanupTimer, appele par realtime-server a cote de
// initCronJobs), et `.unref()` garantit qu'il ne tient pas un process en
// vie.
export const startMemoryCleanupTimer = () => setInterval(() => {
  cleanupExpired(memoryAuthSessions);
  cleanupExpired(memoryRealtimeSessions);

  // Purge des verrous de connexion expires (une table qui ne fait que
  // grossir n'a pas de securite en memoire, elle en consomme).
  purgeStaleLoginAttempts();

  // Purge old friend requests (>30 days)
  const cutoff30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  for (const [id, req] of memoryFriendRequests) {
    if (req.timestamp && req.timestamp < cutoff30d && req.status !== 'pending') {
      memoryFriendRequests.delete(id);
    }
  }

  // Purge old notifications (>30 days, already read)
  for (const [id, notif] of memoryNotifications) {
    if (notif.createdAt && notif.createdAt < cutoff30d && notif.isRead) {
      memoryNotifications.delete(id);
      const userUnread = memoryUnreadByUser.get(notif.userId);
      if (userUnread) userUnread.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

/**
 * Create an auth session with a 6-hour TTL. Persists to memory and Supabase.
 * @param {string} userId - User UUID
 * @returns {{ token: string, userId: string, expiresAt: string, user: object }}
 */
export const createAuthSession = async (userId) => {
  const session = await createTokenRecord('auth', userId);
  return { ...session, user: getUserById(userId) };
};

/**
 * Get an auth session by token, auto-deleting if expired or user not found.
 * @param {string} token - Session token (en clair, tel que recu par le client)
 * @param {object} [opts] - { skipRotation: true } pour un appelant qui ne peut
 *   pas transmettre le nouveau cookie (ex. verification TOTP : si la rotation
 *   y emettait un Set-Cookie, le cookie de la 2FA serait ecrase par celui de la
 *   session mere).
 * @returns {{ userId: string, user: object }|null} Session with user or null
 */
export const getAuthSession = (token, opts = {}) => {
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const session = memoryAuthSessions.get(tokenHash);
  if (!session) return null;
  if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
    memoryAuthSessions.delete(tokenHash);
    return null;
  }
  const user = getUserById(session.userId);
  if (!user) { memoryAuthSessions.delete(tokenHash); return null; }

  // Sanction bloquante : la session est detruite, pas seulement refusee.
  //
  // Sans ce controle, un bannissement ne prendrait effet qu'a la prochaine
  // connexion, alors que les sessions durent des heures : un joueur banni
  // continuerait de jouer, de signer des matchs et de.manoeuvrer de l'argent
  // avec une session deja ouverte. Supprimer la session ferme aussi toutes
  // les sessions en cours, pas seulement celle-ci — c'est le comportement
  // attendu d'un bannissement.
  //
  // Un avertissement ou un simple classement ne bloquent rien : seuls
  // `temporary_ban` et `permanent_ban` arretent la session.
  if (getBlockingSanction(session.userId)) {
    memoryAuthSessions.delete(tokenHash);
    return null;
  }

  // Rotation apres 30 min. Elle ne supprime pas l'ancien token : elle le
  // supplante pendant une fenetre de grace et renvoie le nouveau token a
  // l'appelant via `opts.emitToken`, qui le transmet au navigateur dans le
  // Set-Cookie de la reponse en cours.
  if (!opts.skipRotation) {
    // Session deja renouvellee dont le client n'a toujours pas recupere le
    // nouveau cookie : on le represente. Ce cas est distinct de la rotation
    // initiale (verrouillee par `rotationEmittedAt`), sinon le client resterait
    // bloque sur un token qu'il n'a pas encore remplace.
    if (session.pendingToken) {
      if (typeof opts.emitToken === 'function') opts.emitToken(session.pendingToken);
    } else if (!session.rotationEmittedAt) {
      const sessionAge = Date.now() - new Date(session.issuedAt).getTime();
      if (sessionAge > SESSION_ROTATION_MS) {
        // Anti-tempete : sans ce verrou, deux requetes paralleles declenchent
        // deux rotations et la seconde ecrase le cookie de la premiere.
        session.rotationEmittedAt = Date.now();
        rotateAuthSession(session, user)
          .then((newToken) => { if (newToken && typeof opts.emitToken === 'function') opts.emitToken(newToken); })
          .catch(err => { delete session.rotationEmittedAt; log.error('Échec de la rotation de session', err); });
      }
    }
  }

  // La copie retournee ne doit jamais’exposer le successeur en clair.
  const { pendingToken: _pending, ...safeSession } = session;
  return { ...safeSession, user };
};

/**
 * Rotate an auth session: issue a successor token and keep the previous one
 * valid for a grace window.
 * @param {object} session - session entry (indexee par empreinte)
 * @returns {Promise<string|null>} the new token, to be delivered to the client
 */
const rotateAuthSession = async (session, user) => {
    // La borne absolue est heritee de la session mere et NON recalculee : c est
    // elle qui empeche une session renouvelee de vivre indefiniment. Elle est
    // stockee dans `expiresAt` de la mere, donc elle survit a un redemarrage.
// La borne est HERITEE de la mere, jamais recalculee depuis `expiresAt` : le
  // recalculer la ferait avancer de 6 h a chaque rotation, et ce ne serait plus
  // un plafond mais une expiration glissante de plus.
  const newSession = await createTokenRecord('auth', session.userId, {}, session.absoluteExpiresAt);
    const newHash = hashSessionToken(newSession.token);
    const newEntry = memoryAuthSessions.get(newHash);

  // La session mere a pu etre supprimee pendant l'ecriture (deconnexion,
  // changement de mot de passe, suppression de compte). Sans ce controle, la
  // rotation en vol recreait une session valide de 6 h apres le logout.
  if (!memoryAuthSessions.has(session.tokenHash)) {
    memoryAuthSessions.delete(newHash);
    sbFire('deleteAuthSession', () => sbDelete('auth_sessions', { token: newHash }));
    log.info('Rotation de session abandonnee : session revoquee entre-temps');
    return null;
  }

if (newEntry) {
      newEntry.user = user;
      // Ligne de filiation vers la session mere. SANS elle, une deconnexion
      // faite avec le jeton FILS (le cas normal apres rotation) ne supprimait
      // que le fils : la mere demeurait valable jusqu au prochain nettoyage,
      // et un cookie vole survivait au logout de la victime.
      newEntry.supersedes = session.tokenHash;
      // La filiation doit survivre au redemarrage : sinon, apres un deploiement,
      // un logout ne remonte plus la chaine et la mere reste valable — un cookie
      // vole survit au logout de la victime.
      if (await lineageSupporte()) {
        sbFire('persistSessionLineage', () =>
          sbUpdate('auth_sessions', { token: newHash }, { supersedes: session.tokenHash })
        );
      }
    // La session mere herite du marquage 2FA : sans ca, exiger un nouveau
    // code TOTP a chaque rotation alors que la session vient d'etre validee.
    if (session.admin2faVerified && session.admin2faExpires > Date.now()) {
      newEntry.admin2faVerified = true;
      newEntry.admin2faExpires = session.admin2faExpires;
    }
  }
  // La session mere reste valable le temps que le client recupere le nouveau
  // cookie. Elle est supprimee par `cleanupExpired` au dela de la grace.
  session.supersededAt = Date.now();
  session.supersededBy = newHash;
  // Le token successeur est memorise EN CLAIR, uniquement en RAM et pour la
  // duree de la grace. La rotation est asynchrone : elle se termine souvent
  // apres l'ecriture de la reponse qui devait porter le Set-Cookie. Sans cette
  // memorisation, le nouveau token serait perdu et le client resterait
  // indefiniment sur l'ancien — la rotation ne servirait a rien.
  session.pendingToken = newSession.token;
  return newSession.token;
};

/**
 * Delete an auth session from memory and Supabase.
 * @param {string} token - Session token (en clair)
 */
export const deleteAuthSession = (token) => {
  if (!token) return;
  const tokenHash = hashSessionToken(token);
  const session = memoryAuthSessions.get(tokenHash);
// Une session supplantee doit entrainer TOUTE sa descendance, et non pas
    // seulement son successeur direct.
    //
    // Le code supprimait `[jeton presente, son successeur immediat]`. Presents
    // le jeton mere A apres une rotation A->B, il supprimait A et B : correct.
    // Mais presenter le jeton FILS B — le cas normal a la deconnexion, puisque
    // c'est le cookie courant — ne supprimait que B, et A demeurait valable
    // jusqu au prochain `cleanupExpired`. Un cookie vole survivait donc au
    // logout de la victime.
    //
    // On remonte la chaine par `supersedes`, et on retire au passage toute
    // fille encore rattachee au jeton present.
    const hashes = new Set([tokenHash]);
    {
      let cursor = memoryAuthSessions.get(tokenHash);
      const garde = new Set([tokenHash]);
      while (cursor?.supersedes && !garde.has(cursor.supersedes)) {
        hashes.add(cursor.supersedes);
        garde.add(cursor.supersedes);
        cursor = memoryAuthSessions.get(cursor.supersedes);
      }
      const present = memoryAuthSessions.get(tokenHash);
      if (present?.supersededBy) hashes.add(present.supersededBy);
    }
    for (const h of hashes) {
      memoryAuthSessions.delete(h);
      sbFire('deleteAuthSession', () => sbDelete('auth_sessions', { token: h }));
    }
  };

/**
 * Mark the STORED auth session as 2FA-verified (5-minute window).
 * Must mutate the stored entry — getAuthSession() returns a copy,
 * so setting flags on its result never persists (admin 2FA bypass bug).
 * @param {string} token - Session token (en clair)
 * @returns {boolean} true if the session was found and marked
 */
export const markAdmin2faVerified = (token) => {
  if (!token) return false;
  const stored = memoryAuthSessions.get(hashSessionToken(token));
  if (!stored) return false;
  const expires = Date.now() + 5 * 60 * 1000;
  stored.admin2faVerified = true;
  stored.admin2faExpires = expires;
  // Suivre la chaine de succession : si une rotation a deja ete emise, le
  // client peut porter le nouveau token et sinon redemander un code.
  let successor = stored.supersededBy ? memoryAuthSessions.get(stored.supersededBy) : null;
  if (successor) {
    successor.admin2faVerified = true;
    successor.admin2faExpires = expires;
  }
  return true;
};

/**
 * Create a realtime (WebSocket) session with a 6-hour TTL.
 * @param {object} params - { userId, pseudo, role }
 * @returns {{ token: string, tokenHash: string, userId: string, pseudo: string, role: string, expiresAt: string }}
 */
export const createRealtimeSession = async ({ userId, pseudo, role }) => {
  return await createTokenRecord('realtime', userId, { pseudo, role });
};

export const getRealtimeSession = (token) => {
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const s = memoryRealtimeSessions.get(tokenHash);
  if (!s) return null;
  if (s.expiresAt && new Date(s.expiresAt) < new Date()) {
    memoryRealtimeSessions.delete(tokenHash);
    return null;
  }
  // Sanction bloquante : le socket est detruit, comme pour `getAuthSession`.
  //
  // Sans ce controle, un joueur banni gardait sa connexion temps reel pendant
  // toute sa duree de vie (6 h). Le rechargement cookie du handshake, lui,
  // passait par `getAuthSession` : seules les sockets DEJA ouvertes
  // survivaient au bannissement — et l'ecart etait invisible.
if (getBlockingSanction(s.userId)) {
      memoryRealtimeSessions.delete(tokenHash);
      return null;
    }
    // Le role est RELU, pas reutilise depuis la session.
    //
    // `role` etait fige a la creation de la session temps reel. Une session vit
    // 6 h : un administrateur retrograde gardait donc `role === 'admin'` sur
    // toutes ses sockets pendant toute cette duree. Concretement,
    // `notification:push` n'autorise que soi-meme OU un admin — un admin
    // retrograde continuait donc d ecrire dans le telephone de n'importe quel
    // joueur pendant des heures apres sa retrogradation.
    //
    // C est le meme defaut que celui corrige pour le bannissement ci-dessus :
    // le controle portait sur l'evenement declencheur, pas sur l'etat courant.
    const user = getUserById(s.userId);
    if (!user) {
      memoryRealtimeSessions.delete(tokenHash);
      return null;
    }
    return { ...s, role: user.role };
  };

/**
 * Find a valid realtime session for a user, or create one.
 * Used by the Socket.io cookie fallback (no token in handshake).
 */
export const getOrCreateRealtimeSessionForUser = async (userId) => {
  const now = new Date();
  for (const s of memoryRealtimeSessions.values()) {
    if (s.userId === userId && s.expiresAt && new Date(s.expiresAt) > now) {
      // Copie sans l'empreinte interne : la valeur de retour part au client
      // (`{ session }` sur la route de bootstrap).
      const { tokenHash: _hash, ...safe } = s;
      return safe;
    }
  }
  const user = getUserById(userId);
  return await createRealtimeSession({ userId, pseudo: user?.pseudo || 'Joueur', role: user?.role || 'player' });
};

export const deleteRealtimeSession = (token) => {
  if (!token) return;
  const tokenHash = hashSessionToken(token);
  memoryRealtimeSessions.delete(tokenHash);
  sbFire('deleteRealtimeSession', () => sbDelete('realtime_sessions', { token: tokenHash }));
};

export const deleteRealtimeSessionsForUser = (userId) => {
  const hashes = [];
  for (const [tokenHash, session] of memoryRealtimeSessions) {
    if (session.userId === userId) hashes.push(tokenHash);
  }
  for (const tokenHash of hashes) {
    memoryRealtimeSessions.delete(tokenHash);
  }
  sbFire('deleteRealtimeSessionsForUser', () => sbDelete('realtime_sessions', { user_id: userId }));
};

// ─── Push Subscriptions ─────────────────────────────────────────────────────
export const upsertPushSubscription = (userId, subscription) => {
  evictOldest(memoryPushSubscriptions, MAX_PUSH_SUBSCRIPTIONS);
  // P9 C1 (audit-3) : le userId doit vivre DANS le payload memoire, pas
  // seulement dans la colonne Supabase. La resolution utilisateur ->
  // souscriptions (getPushSubscriptionsForUser, purge a la suppression de
  // compte) filtre sur le payload : le front n'envoie pas de userId (la route
  // fournit l'acteur authentifie via la session), donc sans cette fusion
  // aucune souscription n'etait jamais retrouvee - Web Push livrait 0
  // notification a tout le monde, en silence.
  memoryPushSubscriptions.set(subscription.endpoint, { ...subscription, userId });
  sbFire('upsertPushSubscription', () => sbUpsert('push_subscriptions', { user_id: userId, endpoint: subscription.endpoint, payload: subscription, updated_at: getNow() }));
};

export const removePushSubscription = (endpoint) => {
  memoryPushSubscriptions.delete(endpoint);
  sbFire('removePushSubscription', () => sbDelete('push_subscriptions', { endpoint }));
};

export const getPushSubscriptionsForUser = (userId) => {
  const subs = [];
  for (const [endpoint, payload] of memoryPushSubscriptions) {
    if (payload.userId === userId || payload.user_id === userId) subs.push(payload);
  }
  return subs;
};

export const countPushSubscriptions = () => memoryPushSubscriptions.size;

// ─── Chat ───────────────────────────────────────────────────────────────────
export const normalizeChatChannelPayload = (channel) => {
  const createdAt = channel?.createdAt || channel?.created_at || getNow();
  const updatedAt = channel?.updatedAt || channel?.updated_at || channel?.lastMessageAt || createdAt;
  return {
    id: `${channel?.id || ''}`.trim(),
    type: channel?.type || 'private',
    name: `${channel?.name || 'Canal ZOYD'}`.trim(),
    participants: normalizeChatParticipants(channel?.participants),
    unreadCount: Number(channel?.unreadCount || 0),
    lastMessageAt: channel?.lastMessageAt,
    isMuted: Boolean(channel?.isMuted),
    scope: channel?.scope === 'public' ? 'public' : 'participants',
    inbox: channel?.inbox === 'all' ? 'all' : 'participants',
    createdAt, updatedAt,
  };
};

export const normalizeChatMessagePayload = (message) => ({
  id: `${message?.id || ''}`.trim(),
  channelId: `${message?.channelId || message?.channel_id || ''}`.trim(),
  channelType: message?.channelType || message?.channel_type || 'private',
  senderId: `${message?.senderId || message?.sender_id || ''}`.trim(),
  senderPseudo: `${message?.senderPseudo || message?.sender_pseudo || 'ZOYD'}`.trim(),
  senderAvatar: message?.senderAvatar || message?.sender_avatar,
  text: sanitizeText(`${message?.text || ''}`.trim()),
  timestamp: message?.timestamp || message?.created_at || getNow(),
  isSystem: Boolean(message?.isSystem || message?.is_system),
  isDeleted: Boolean(message?.isDeleted || message?.is_deleted),
  replyTo: message?.replyTo || message?.reply_to,
});

export const getChatChannelById = (channelId) => channelId ? memoryChatChannels.get(channelId) || null : null;

export const getChatChannelsForUser = (userId) => {
  const channels = [];
  for (const channel of memoryChatChannels.values()) {
    if (channel.inbox === 'all' || channel.participants.includes(userId)) {
      channels.push({ ...channel, unreadCount: getUnreadCountForUser(channel.id, userId) });
    }
  }
  return channels;
};

export const upsertChatChannel = (channel) => {
  const existing = getChatChannelById(channel.id);
  const next = normalizeChatChannelPayload({ ...existing, ...channel });
  memoryChatChannels.set(next.id, next);

  // Evict oldest entries when limit is exceeded
  if (memoryChatChannels.size > MAX_CHAT_CHANNELS) {
    const entries = [...memoryChatChannels.entries()]
      .sort((a, b) => new Date(a[1].updatedAt || 0) - new Date(b[1].updatedAt || 0));
    const toEvict = entries.slice(0, memoryChatChannels.size - MAX_CHAT_CHANNELS);
    for (const [id] of toEvict) {
      if (id === 'global') continue;
      memoryChatChannels.delete(id);
    }
  }

  sbFire('upsertChatChannel', () => sbUpsert('chat_channels', { id: next.id, type: next.type, payload: next, created_at: next.createdAt, updated_at: next.updatedAt }));
  return next;
};

export const appendChatMessage = async (message) => {
  return withChannelMutex(message.channelId, async () => {
    const channel = getChatChannelById(message.channelId);
    if (!channel) throw makeError('CHANNEL_NOT_FOUND', 'Canal de discussion introuvable.');

    const nextMessage = normalizeChatMessagePayload({
      ...message, channelType: message.channelType || channel.type, timestamp: message.timestamp || getNow(),
    });

    const msgs = memoryChatMessages.get(nextMessage.channelId) || [];
    msgs.push(nextMessage);
    if (msgs.length > 500) msgs.splice(0, msgs.length - 500);
    memoryChatMessages.set(nextMessage.channelId, msgs);

    sbFire('appendChatMessage', () => sbUpsert('chat_messages', { id: nextMessage.id, channel_id: nextMessage.channelId, payload: nextMessage, created_at: nextMessage.timestamp }));
    upsertChatChannel({ ...channel, lastMessageAt: nextMessage.timestamp, updatedAt: nextMessage.timestamp });

    return nextMessage;
  });
};

export const getChatMessagesForChannel = (channelId, limit = 200, userId) => {
  if (userId) {
    const channel = memoryChatChannels.get(channelId);
    if (!channel) return [];
    const members = channel.members || [];
    const isMember = channel.type === 'global' || members.includes(userId);
    if (!isMember) return [];
  }
  const msgs = memoryChatMessages.get(channelId) || [];
  return msgs.slice(-Math.max(1, Number(limit || 200)));
};

export const markChatChannelRead = async (channelId, userId, readAt = getNow()) => {
  return withChannelMutex(channelId, () => {
    memoryChatReads.set(`${channelId}:${userId}`, readAt);
    if (memoryChatReads.size > 50000) {
      const oldest = memoryChatReads.keys().next().value;
      memoryChatReads.delete(oldest);
    }
    sbFire('markChatChannelRead', () => sbUpsert('chat_reads', { channel_id: channelId, user_id: userId, read_at: readAt }));
    return { channelId, userId, readAt };
  });
};

export const getUnreadCountForUser = (channelId, userId) => {
  const readAt = memoryChatReads.get(`${channelId}:${userId}`) || '1970-01-01T00:00:00.000Z';
  const msgs = memoryChatMessages.get(channelId) || [];
  return msgs.filter((m) => m.timestamp > readAt && m.senderId !== userId).length;
};

export const ensureGlobalChatChannel = () =>
  upsertChatChannel({
    id: 'global', type: 'global', name: 'Chat Global ZOYD',
    participants: [], unreadCount: 0, isMuted: false,
    scope: 'public', inbox: 'all', createdAt: getNow(), updatedAt: getNow(),
  });

// ─── State Snapshots (matches, tournaments) ─────────────────────────────────
/**
 * PIEGE — NE PLUS APPELER POUR UN CHEMIN D ARGENT.
 *
 * Cette fonction ecrit la collection ENTIERE, en un upsert inconditionnel,
 * avec une revision calculee en MEMOIRE. Deux defauts, tous deux payants :
 *
 *   1. elle ecrase les actions concurrentes des autres entites, et SUPPRIME
 *      les entites absentes de l'instantane ;
 *   2. la revision ecrite peut RECULER en base (celle de la memoire + 1,
 *      pas celle reellement lue) : le compare-and-swap perd alors sa
 *      garantie, et un conflits peut etre detecte trop tard — apres
 *      l'ecriture.
 *
 * Toute ecriture doit passer par `upsertStateEntity`, qui est CONDITIONNELLE
 * (`revision` comparee a celle observee) et n efface jamais une entite
 * absente de la liste. Les helpers `state-helpers.mjs` (`saveMatches`,
 * `saveTournaments`, `saveLeagues`, `saveBrLobbies`) le font deja.
 *
 * Au 2026-11-10, il ne reste plus AUCUN appelant en production : les
 * routes comme les crons ecrivent par entite (migration C5). La fonction
 * est conservee pour son test et comme point de comparaison.
 */
/**
 * Replace an entire state collection (e.g. matches, tournaments) with retry.
 * Updates memory and syncs to Supabase in batches of 100 with 3 retries each.
 * @param {string} kind - Collection kind identifier
 * @param {object[]} items - Full array of items to replace the collection with
 */
export const replaceStateCollection = async (kind, items) => {
  // Pendant un reload, toute écriture serait écrasée puis perdue : on refuse
  // (503 SERVER_BUSY) pour que l'appelant réessaie après.
  if (reloadInProgress) {
    throw makeError('SERVER_BUSY', 'Rechargement en cours, réessaie dans un instant.');
  }
  // ÉTAT NON FIABLE : des tables n'ont pas pu être chargées. Écrire maintenant
  // reviendrait à supprimer en base tout ce qui manque du batch (donc
  // potentiellement TOUS les matchs/tournois/ligues). On refuse tout.
  if (!stateTrusted) {
    throw makeError(
      'SERVER_BUSY',
      'Base de données indisponible, écriture refusée pour eviter une perte de données.',
    );
  }

  const itemIds = new Set(items.map((item) => item.id));
  if (!memoryStateByKind.has(kind)) memoryStateByKind.set(kind, new Map());
  const kindMap = memoryStateByKind.get(kind);

  // Sauvegarde pour rollback : en cas d'échec d'écriture, l'état mémoire doit
  // revenir à sa valeur d'origine, sinon le prochain appel compare un état
  // « optimiste » à la base et la divergence devient invisible.
  const previousById = new Map(kindMap);
  const previousFlatKeys = new Set(memoryStateSnapshots.keys());
  const previousRevisions = new Map(memoryStateRevisions);
  const rollbackMemory = () => {
    kindMap.clear();
    for (const [id, payload] of previousById) kindMap.set(id, payload);
    // On ne retire QUE les cles du kind courant : `previousFlatKeys` contient
    // TOUTES les entites, tous kinds confondus. Les supprimer toutes laissait
    // le miroir plat incoherent - les kinds tiers disparaisaient de
    // `memoryStateSnapshots` alors que leurs entites restaient vivantes
    // (`snapshotsInMemory` exposait alors un compte faux).
    for (const key of previousFlatKeys) {
      if (key.startsWith(`${kind}:`)) memoryStateSnapshots.delete(key);
    }
    for (const item of items) memoryStateSnapshots.set(`${kind}:${item.id}`, item);
    memoryStateRevisions.clear();
    for (const [k, v] of previousRevisions) memoryStateRevisions.set(k, v);
  };

  // Update memory (both flat and per-kind maps)
  for (const item of items) {
    memoryStateSnapshots.set(`${kind}:${item.id}`, item);
    kindMap.set(item.id, item);
  }

  // Remove stale
  const idsToDelete = [];
  for (const id of kindMap.keys()) {
    if (!itemIds.has(id)) idsToDelete.push(id);
  }
  for (const id of idsToDelete) {
    memoryStateSnapshots.delete(`${kind}:${id}`);
    kindMap.delete(id);
    memoryStateRevisions.delete(`${kind}:${id}`);
  }

  if (!supabase) {
    for (const item of items) {
      const k = `${kind}:${item.id}`;
      memoryStateRevisions.set(k, (previousRevisions.get(k) ?? 0) + 1);
    }
    return;
  }
  // Les IDs évincés doivent aussi disparaître en base, sinon le prochain
  // reload les ressuscite (divergence mémoire/base).
  if (idsToDelete.length > 0) {
    await sbDeleteKindEntities(kind, idsToDelete);
  }
  if (items.length === 0) {
    // Collection vidée : purge totale du kind en base.
    await sbDeleteKindEntities(kind, null);
    return;
  }
  // Sync to Supabase (batch upsert with retry). Quand la colonne
  // `revision` existe, chaque ligne porte la revision de la MEMOIRE + 1.
  // ATTENTION : ce n est PAS « l observee + 1 » - la revision reellement
  // lue en base n est pas consultee ici. Une ecriture en bloc peut donc
  // faire RECULER la revision en base quand une autre instance a ecrit
  // entre temps : le compare-and-swap perd alors sa garantie (un conflit
  // peut etre detecte TROP TARD, apres l ecriture qui l a provoque).
  // C est pourquoi AUCUN chemin d argent n ecrit plus en bloc : les writes
  // passent par `upsertStateEntity`, qui est conditionnel et relit la base.
  const stateSupported = await occStateSupporte();
  const rows = items.map(item => {
    const k = `${kind}:${item.id}`;
    const nextRevision = (previousRevisions.get(k) ?? 0) + 1;
    return {
      kind, entity_id: item.id, payload: item, updated_at: getNow(),
      ...(stateSupported ? { revision: nextRevision } : {}),
    };
  });
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    let upserted = false;
    for (let attempt = 1; attempt <= 3 && !upserted; attempt++) {
      upserted = await sbUpsert('state_snapshots', batch);
      if (!upserted && attempt < 3) {
        const delay = attempt * 1000;
        log.warn(`replaceStateCollection(${kind}) batch ${i} attempt ${attempt} failed — retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    if (!upserted) {
      // FAIL CLOSED. Avalent l'erreur, la route répondait 200 au client alors
      // que la base n'avait rien : au redémarrage le résultat de match
      // 'pending' disparaissait et la cagnotte restait gelée, ou (pire) le
      // règlement était rejoué et créditait deux fois.
      rollbackMemory();
      markStateWriteFailure('ecriture d etat impossible');
      throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
    }
  }
  for (const item of items) {
    const k = `${kind}:${item.id}`;
    memoryStateRevisions.set(k, (previousRevisions.get(k) ?? 0) + 1);
  }
};

/**
 * Delete state_snapshots rows for a kind (optionally restricted to entity ids).
 * @param {string} kind
 * @param {string[]|null} entityIds - null = tout le kind
 */
const sbDeleteKindEntities = async (kind, entityIds) => {
  if (!supabase) return;
  try {
    let q = supabase.from('state_snapshots').delete().eq('kind', kind);
    if (entityIds) q = q.in('entity_id', entityIds);
    const { error } = await q;
    if (error) log.error('Erreur de suppression de state_snapshots', { message: error.message });
  } catch (err) {
    log.error('Erreur de suppression de state_snapshots', { message: err.message });
  }
};

// O(1) per-kind lookup — no full scan needed
/**
 * Get all entities in a state collection by kind. O(1) lookup.
 * @param {string} kind - Collection kind identifier (e.g. "match", "tournament")
 * @returns {object[]} Array of state entities for that kind
 */
export const getStateCollection = (kind) => {
  const kindMap = memoryStateByKind.get(kind);
  if (!kindMap) return [];
  return Array.from(kindMap.values());
};

/**
 * Dettes de reglement, lues dans l'etat en memoire.
 *
 * Le comptage vit ICI, et non dans les moteurs, pour deux raisons : `/api/health`
 * est produit par `persistence`, donc importer les moteurs creerait un cycle ;
 * et c'est de toute facon la MEMOIRE que les crons de reprise relisent — c'est
 * donc l'etat qu'il faut observer, pas une source de verite parallele.
 *
 * `pendingPayouts` = gains non verses. `pendingRefunds` = remboursements non
 * honores. Les deux sont des dettes : de l'argent attendu par un joueur, et les
 * crons les rejouent. `uncollectableRefunds` n'en est pas une.
 *
 * D'ou la separation exigee : voir `splitPendingDebts`.
 */
const splitPendingDebts = (kind) => {
  let retryable = 0;
  let uncollectable = 0;
  for (const item of getStateCollection(kind)) {
    const payouts = Array.isArray(item?.pendingPayouts) ? item.pendingPayouts.length : 0;
    const refunds = Array.isArray(item?.pendingRefunds) ? item.pendingRefunds.length : 0;
    const abandoned = Array.isArray(item?.uncollectableRefunds) ? item.uncollectableRefunds.length : 0;
    retryable += payouts + refunds;
    uncollectable += abandoned;
  }
  return { retryable, uncollectable, total: retryable + uncollectable };
};

// O(1) single entity lookup
export const getStateEntity = (kind, entityId) => {
  const kindMap = memoryStateByKind.get(kind);
  return kindMap ? kindMap.get(entityId) || null : null;
};

// Upsert a single entity (avoids full collection replacement)
export const upsertStateEntity = async (kind, entity) => {
  // Mêmes verrous que `replaceStateCollection` : écrire pendant un rechargement
  // ou sur un état non fiable produirait une divergence invisible.
  if (reloadInProgress) {
    throw makeError('SERVER_BUSY', 'Rechargement en cours, réessaie dans un instant.');
  }
  if (!stateTrusted) {
    throw makeError(
      'SERVER_BUSY',
      'Base de données indisponible, écriture refusée pour eviter une perte de données.',
    );
  }

  if (!memoryStateByKind.has(kind)) memoryStateByKind.set(kind, new Map());
  const kindMap = memoryStateByKind.get(kind);

  // Plafond mémoire : on évince le plus ancien de la MÉMOIRE seulement.
  //
  // Le code supprimait aussi la ligne en base. C'était une perte sèche : à
  // 10 000 entités d'un kind (matchs, ligues…), l'éviction supprimait
  // définitivement un enregistrement — alors qu'un match porte une cagnotte et
  // un historique de règlement. Entre une divergence mémoire/base sur une
  // entité ancienne et la destruction de données financières, on choisit la
  // divergence, et on la rend visible dans les logs.
  if (kindMap.size >= MAX_STATE_PER_KIND && !kindMap.has(entity.id)) {
    const oldest = kindMap.keys().next().value;
    kindMap.delete(oldest);
    memoryStateSnapshots.delete(`${kind}:${oldest}`);
    // L entite sort de la MEMOIRE, pas de la base : on compte l ecart
    // pour que le controle d integrite ne le confonde pas avec une perte.
    memoryStateEvictions.set(kind, (memoryStateEvictions.get(kind) || 0) + 1);
    log.warn('Entite d\'état evitee de la mémoire (conservee en base)', {
      kind, entityId: oldest, cap: MAX_STATE_PER_KIND,
    });
  }

  // Screenshot mémoire AVANT mutation : si l'écriture en base échoue, l'état
  // doit revenir à sa valeur d'origine (nouvelle -> absente, existante ->
  // valeur précédente), sinon le prochain appel compare un état « optimiste »
  // à la base et la divergence devient invisible.
  const key = `${kind}:${entity.id}`;
  const ancien = kindMap.has(entity.id) ? kindMap.get(entity.id) : null;
  const revisionAncienne = memoryStateRevisions.has(key) ? memoryStateRevisions.get(key) : null;
  kindMap.set(entity.id, entity);
  memoryStateSnapshots.set(key, entity);

  if (supabase) {
    const supported = await occStateSupporte();
    if (supported) {
      // Écriture conditionnelle : ne touche la ligne que si sa révision est
      // toujours celle observée. 0 ligne = une autre instance a écrit ;
      // pour une entité nouvelle (jamais vue), la ligne n'existe pas non
      // plus — on distingue par `ancien` (null = création, sinon conflit).
      const observee = revisionAncienne ?? 0;
      if (ancien !== null || revisionAncienne !== null) {
        const resultat = await ecrireStateEntitySiRevision(kind, entity.id, observee, entity);
        if (resultat === OCC_CONFLIT) {
          // Conflit : une AUTRE instance a ecrit cette entite.
          //
          // On ADOPTE son etat au lieu de restaurer le notre (perime) :
          //  - la memoire servirait sinon une version perimee alors que la
          //    base en tient une plus recente ;
          //  - et surtout, la revision locale n avancant pas, CHAQUE
          //    ecriture ulterieure rejouait le meme compare-and-swap et
          //    echouait : l entite devenait DEFINITIVEMENT inecrivable
          //    depuis cette instance (tout ce qui passe par elle - check-in,
          //    resultat, litige - restait en 409, sans reprise possible).
          //
          // Le rejeu de l appelant repart de l etat FRAIS : le moteur
          // recalcule depuis la memoire, redevenue coherente.
          const frais = await rechargerStateEntity(kind, entity.id);
          if (frais) {
            kindMap.set(entity.id, frais.payload);
            memoryStateSnapshots.set(key, frais.payload);
            memoryStateRevisions.set(key, frais.revision);
          } else {
            // La ligne a disparu en base (suppression concurrente) : l
            // entite n existe plus. On la retire de la memoire (le miroir
            // ne doit pas montrer une entite fantome) ET on oublie sa
            // revision : le prochain essai part du principe « creation ».
            kindMap.delete(entity.id);
            memoryStateSnapshots.delete(key);
            memoryStateRevisions.delete(key);
          }
          throw makeError('STATE_CONFLICT', 'Une autre instance a modifié cette entité. Réessaie.');
        }
        if (resultat === OCC_ECHEC) {
          kindMap.set(entity.id, ancien);
          memoryStateSnapshots.set(key, ancien);
          markStateWriteFailure('ecriture d etat impossible');
          throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
        }
        // Succès : révision locale = observee + 1.
        memoryStateRevisions.set(key, observee + 1);
      } else {
        // Création : INSERT (et non upsert).
        //
        // Un upsert ECRAASSAIT une ligne deja presente et REMETTAIT sa
        // revision a 1 : la revision RECULAIT en base - le compare-and-swap
        // perdait sa garantie, et l entite ecrasee par une autre instance
        // disparaissait sans trace.
        //
        // L INSERT refuse le doublon (23505) : c est un CONFLIT attendu,
        // pas une panne. On adopte alors l etat deja present, comme pour
        // un conflit de revision.
        const insere = await sbInsert('state_snapshots', {
          kind, entity_id: entity.id, payload: entity, updated_at: getNow(), revision: 1,
        });
        if (!insere) {
          // Doublon (23505) ou echec d ecriture : on relit la base pour
          // savoir lequel des deux, et on agit en consequence.
          const frais = await rechargerStateEntity(kind, entity.id);
          if (frais) {
            kindMap.set(entity.id, frais.payload);
            memoryStateSnapshots.set(key, frais.payload);
            memoryStateRevisions.set(key, frais.revision);
            throw makeError('STATE_CONFLICT', 'Une autre instance a créé cette entité. Réessaie.');
          }
          kindMap.delete(entity.id);
          memoryStateSnapshots.delete(key);
          markStateWriteFailure('ecriture d etat impossible');
          throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
        }
        memoryStateRevisions.set(key, 1);
      }
    } else {
      const ok = await sbUpsert('state_snapshots', { kind, entity_id: entity.id, payload: entity, updated_at: getNow() });
      if (!ok) {
        // FAIL CLOSED, comme `replaceStateCollection`. Avaler l'échec renvoyait
        // « réussi » au client alors que la base n'avait rien : un règlement
        // interrompu se relancerait en croyant l'état persisté.
        if (ancien) {
          kindMap.set(entity.id, ancien);
          memoryStateSnapshots.set(key, ancien);
        } else {
          kindMap.delete(entity.id);
          memoryStateSnapshots.delete(key);
        }
        markStateWriteFailure('ecriture d etat impossible');
        throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
      }
      // Sans colonne, la révision mémoire ne porte pas de garantie : on
      // l'incrémente quand même pour garder la structure cohérente.
      memoryStateRevisions.set(key, (revisionAncienne ?? 0) + 1);
    }
  }
};

// ─── Social ─────────────────────────────────────────────────────────────────
/**
 * Demandes d'ami RECUES par ce joueur.
 *
 * Le nom etait ambigu et l'implémentation suivait : elle gardait les demandes
 * ou le joueur etait expediteur OU destinataire. `/api/social/pending` et le
 * bootstrap temps reel servaient donc aussi les demandes envoyees, et
 * `FriendsWidget` — qui affiche `senderPseudo` avec « Accepter / Refuser » —
 * presentait au joueur ses propres demandes, avec des boutons pour les
 * accepter lui-meme.
 *
 * On filtre donc sur la direction : seul celui qui a recu la demande peut y
 * repondre. Rien d'autre n'a besoin des demandes sortantes (`pendingId` est
 * transitoire, et le profil public ne derive aucun etat « envoyee » de cette
 * liste).
 *
 * @param {string} userId - destinataire des demandes cherchees
 * @returns {Array<object>} demandes recues, normalisees pour le front
 */
export const getFriendRequestsForUser = (userId) => {
  const results = [];
  for (const fr of memoryFriendRequests.values()) {
    // Direction INBOUND uniquement : voir le commentaire de la fonction.
    if (fr.target_id !== userId) continue;
    // Normalisation vers la forme consommée par le front (`senderPseudo`,
    // `timestamp`). On renvoyait la ligne DB brute (`sender_id`,
    // `created_at`) : le composant affichait "undefined veut t'ajouter".
    const sender = getPublicUserById(fr.sender_id);
    results.push({
      id: fr.id,
      senderId: fr.sender_id,
      targetId: fr.target_id,
      senderPseudo: sender?.pseudo || 'Joueur',
      senderAvatar: sender?.avatar,
      status: fr.status,
      message: fr.message,
      timestamp: fr.created_at || fr.createdAt || getNow(),
    });
  }
  return results;
};

// O(1) per-user friendship lookup via index
export const getFriendsForUser = (userId) => {
  const friendIds = memoryFriendshipsByUser.get(userId);
  if (!friendIds) return [];
  const friends = [];
  for (const friendId of friendIds) {
    const user = getPublicUserById(friendId);
    if (user) friends.push(user);
  }
  return friends;
};

// O(1) per-user block lookup via index
export const getBlockedUsers = (userId) => {
  const blockedIds = memoryBlocksByUser.get(userId);
  return blockedIds ? [...blockedIds] : [];
};

export const sendFriendRequest = (senderId, targetId, message) => {
  if (senderId === targetId) throw makeError('INVALID_REQUEST', 'Impossible de s’ajouter soi-même.');
  const target = getUserById(targetId);
  if (!target) throw makeError('USER_NOT_FOUND', 'Utilisateur introuvable.');

  for (const fr of memoryFriendRequests.values()) {
    if ((fr.sender_id === senderId && fr.target_id === targetId) || (fr.sender_id === targetId && fr.target_id === senderId)) {
      if (fr.status === 'accepted') throw makeError('ALREADY_FRIENDS', 'Vous êtes déjà amis.');
      if (fr.status === 'pending') throw makeError('REQUEST_PENDING', 'Une demande est déjà en attente.');
    }
  }

  const id = `FR-${crypto.randomUUID()}`;
  const now = getNow();
  const record = { id, sender_id: senderId, target_id: targetId, status: 'pending', message: message || null, created_at: now, updated_at: now };

  memoryFriendRequests.set(id, record);
  evictOldest(memoryFriendRequests, MAX_FRIEND_REQUESTS);
  sbFire('sendFriendRequest', () => sbUpsert('friend_requests', record));
  return { id, senderId, targetId, status: 'pending', message, timestamp: now };
};

export const acceptFriendRequest = (requestId, userId) => {
  const req = memoryFriendRequests.get(requestId);
  if (!req) throw makeError('NOT_FOUND', 'Demande introuvable.');
  if (req.target_id !== userId) throw makeError('UNAUTHORIZED', 'Non autorisé.');

  req.status = 'accepted';
  req.updated_at = getNow();
  memoryFriendRequests.set(requestId, req);
  memoryFriendships.add(`${req.sender_id}:${req.target_id}`);
  memoryFriendships.add(`${req.target_id}:${req.sender_id}`);

  // Update per-user friendship index
  if (!memoryFriendshipsByUser.has(req.sender_id)) memoryFriendshipsByUser.set(req.sender_id, new Set());
  if (!memoryFriendshipsByUser.has(req.target_id)) memoryFriendshipsByUser.set(req.target_id, new Set());
  memoryFriendshipsByUser.get(req.sender_id).add(req.target_id);
  memoryFriendshipsByUser.get(req.target_id).add(req.sender_id);

  sbFire('acceptFriendRequest', () => sbUpsert('friend_requests', req));
  sbFire('acceptFriendRequest', () => sbUpsert('friendships', { user_id_1: req.sender_id, user_id_2: req.target_id, created_at: getNow() }));
  sbFire('acceptFriendRequest', () => sbUpsert('friendships', { user_id_1: req.target_id, user_id_2: req.sender_id, created_at: getNow() }));

  // Le retour est livre tel quel par /api/social/accept et insere direct dans
  // la liste d'amis du front (friendsStore.acceptRequest) : livrer le profil
  // INTERNE (sanitizeUserPayload conserve email, phone, wallet) exposait les
  // donnees privees du demandeur au destinataire. La liste d'amis est, elle,
  // hydratee depuis la version publique (getFriendsForUser ->
  // getPublicUserById) : l'acceptation doit livrer la meme.
  // Audit-4 C1. Le champ `id` (utilise par la notification de la route) et
  // les champs publics survivent — seuls wallet/walletBalance/email/phone/
  // legal sont retires.
  return getPublicUserById(req.sender_id);
};

export const declineFriendRequest = (requestId, userId) => {
  const req = memoryFriendRequests.get(requestId);
  if (!req) throw makeError('NOT_FOUND', 'Demande introuvable.');
  if (req.target_id !== userId) throw makeError('UNAUTHORIZED', 'Non autorisé.');
  req.status = 'declined';
  req.updated_at = getNow();
  memoryFriendRequests.set(requestId, req);
  sbFire('declineFriendRequest', () => sbUpsert('friend_requests', req));
};

export const removeFriend = (userId, friendId) => {
  memoryFriendships.delete(`${userId}:${friendId}`);
  memoryFriendships.delete(`${friendId}:${userId}`);
  // Update per-user friendship index
  memoryFriendshipsByUser.get(userId)?.delete(friendId);
  memoryFriendshipsByUser.get(friendId)?.delete(userId);
  sbFire('removeFriend', () => sbDelete('friendships', { user_id_1: userId, user_id_2: friendId }));
  sbFire('removeFriend', () => sbDelete('friendships', { user_id_1: friendId, user_id_2: userId }));

  for (const [id, fr] of memoryFriendRequests) {
    if ((fr.sender_id === userId && fr.target_id === friendId) || (fr.sender_id === friendId && fr.target_id === userId)) {
      memoryFriendRequests.delete(id);
    }
  }
};

export const blockUser = (blockerId, blockedId) => {
  if (blockerId === blockedId) throw makeError('SELF_BLOCK', 'Impossible de se bloquer soi-même.');
  removeFriend(blockerId, blockedId);
  memoryUserBlocks.add(`${blockerId}:${blockedId}`);
  // Update per-user block index
  if (!memoryBlocksByUser.has(blockerId)) memoryBlocksByUser.set(blockerId, new Set());
  memoryBlocksByUser.get(blockerId).add(blockedId);
  sbFire('blockUser', () => sbUpsert('user_blocks', { blocker_id: blockerId, blocked_id: blockedId, created_at: getNow() }));
};

export const unblockUser = (blockerId, blockedId) => {
  memoryUserBlocks.delete(`${blockerId}:${blockedId}`);
  memoryBlocksByUser.get(blockerId)?.delete(blockedId);
  sbFire('unblockUser', () => sbDelete('user_blocks', { blocker_id: blockerId, blocked_id: blockedId }));
};

// ─── Notifications ──────────────────────────────────────────────────────────
export const createNotification = (userId, type, title, message, priority, actionUrl, metadata) => {
  const id = `NOTIF-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().substring(0, 4)}`;
  const now = getNow();
  const notification = { id, userId, type, title, message, priority, actionUrl, metadata, isRead: false, createdAt: now };

  memoryNotifications.set(id, notification);
  // Update per-user unread index
  if (!memoryUnreadByUser.has(userId)) memoryUnreadByUser.set(userId, new Set());
  memoryUnreadByUser.get(userId).add(id);

  sbFire('createNotification', () => sbUpsert('user_notifications', {
    id, user_id: userId, type, title, message, priority,
    action_url: actionUrl || null, metadata: metadata || null,
    is_read: false, created_at: now,
  }));

  return notification;
};

// O(1) per-user unread lookup via index
export const getUnreadNotificationsForUser = (userId) => {
  const unreadIds = memoryUnreadByUser.get(userId);
  if (!unreadIds) return [];
  const results = [];
  for (const id of unreadIds) {
    const n = memoryNotifications.get(id);
    if (n && !n.isRead) results.push(n);
  }
  return results;
};

export const markNotificationAsRead = (userId, notificationId) => {
  const n = memoryNotifications.get(notificationId);
  if (!n || n.userId !== userId) return false;
  n.isRead = true;
  memoryNotifications.set(notificationId, n);
  memoryUnreadByUser.get(userId)?.delete(notificationId);
  if (supabase) supabase.from('user_notifications').update({ is_read: true }).eq('id', notificationId).then(() => {}).catch((err) => log.warn('Échec de synchronisation : marquage de la notification comme lue', { notificationId, error: err.message }));
  return true;
};

export const markAllNotificationsAsRead = (userId) => {
  let count = 0;
  const unreadIds = memoryUnreadByUser.get(userId);
  if (unreadIds) {
    for (const id of unreadIds) {
      const n = memoryNotifications.get(id);
      if (n && !n.isRead) { n.isRead = true; memoryNotifications.set(id, n); count++; }
    }
    unreadIds.clear();
  }
  if (supabase && count > 0) supabase.from('user_notifications').update({ is_read: true }).eq('user_id', userId).eq('is_read', false).then(() => {}).catch((err) => log.warn('Échec de synchronisation : marquage de toutes les notifications comme lues', { userId, error: err.message }));
  return count;
};

// ─── Memory Cleanup ──────────────────────────────────────────────────────────
export const cleanupMemoryChatReads = () => {
  const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
  const cutoff = new Date(Date.now() - maxAge).toISOString();
  for (const [key, readAt] of memoryChatReads) {
    if (readAt < cutoff) memoryChatReads.delete(key);
  }
};

export const cleanupMemoryNotifications = () => {
  const maxAge = 30 * 24 * 60 * 60 * 1000; // 30 days
  const cutoff = new Date(Date.now() - maxAge).toISOString();
  for (const [id, n] of memoryNotifications) {
    if (n.isRead && n.createdAt < cutoff) memoryNotifications.delete(id);
  }
};

export const cleanupMemoryFriendRequests = () => {
  const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
  const cutoff = new Date(Date.now() - maxAge).toISOString();
  for (const [id, fr] of memoryFriendRequests) {
    if ((fr.status === 'declined' || fr.status === 'cancelled') && fr.created_at < cutoff) {
      memoryFriendRequests.delete(id);
    }
  }
};

export const getMemoryChatChannels = () => memoryChatChannels;

// ─── FedaPay Transaction Idempotency ────────────────────────────────────────
export const hasTransactionBeenProcessed = async (transactionId) => {
  if (memoryProcessedTransactions.has(transactionId)) return true;
  try {
    const rows = await sbSelect('processed_transactions', { transaction_id: transactionId }, 'transaction_id');
    if (rows && rows.length > 0) {
      memoryProcessedTransactions.add(transactionId);
      return true;
    }
  } catch { /* ignore — will be caught by rate limit or processing check */ }
  return false;
};

/**
 * Atomically claim a transaction for idempotent processing.
 * Checks memory first, then DB, and marks it as processed.
 * @param {string} transactionId - FedaPay transaction ID
 * @param {string} userId - User who initiated the transaction
 * @param {number} amountZC - Transaction amount in ZC
 * @returns {Promise<boolean>} True if newly claimed, false if already processed
 */
export const claimTransaction = async (transactionId, userId, amountZC) => {
  // Check memory cache first (fast path)
  if (memoryProcessedTransactions.has(transactionId)) return false;

  // Check DB as source of truth BEFORE adding to memory
  try {
    const rows = await sbSelect('processed_transactions', { transaction_id: transactionId }, 'transaction_id');
    if (rows && rows.length > 0) {
      memoryProcessedTransactions.add(transactionId);
      return false;
    }
  } catch { /* if DB check fails, proceed with memory-only dedup */ }

  // Now safe to add to memory and persist
  memoryProcessedTransactions.add(transactionId);
  if (memoryProcessedTransactions.size > MAX_PROCESSED_TX) {
    const first = memoryProcessedTransactions.values().next().value;
    memoryProcessedTransactions.delete(first);
  }
  // CRITIQUE : la revendication d'idempotence doit survivre au redémarrage.
  // Si l'ecriture echoue et qu'on la laisse en RAM, la même transaction
  // FedaPay est créditée une SECONDE fois au prochain boot.
  //
  // `insert` et non `upsert` : sur une cle primaire, l'upsert MET A JOUR la
  // ligne existante et renvoie donc succes. Deux instances concurrentes
  // passeraient toutes deux la revendication, et la seconde ecraserait la
  // premiere au lieu d'echouer — double credit. L'insert echoue (23505) sur
  // doublon, ce qui est le comportement voulu. Le verrou en memoire ne ferme
  // cette fenetre qu'a l'interieur d'un seul processus.
  const claimed = await sbInsert('processed_transactions', { transaction_id: transactionId, user_id: userId, amount_zc: amountZC });
  if (supabase && !claimed) {
    memoryProcessedTransactions.delete(transactionId);
    throw makeError('SERVER_BUSY', 'Vérification du paiement impossible, réessaie.');
  }
  return true;
};

/**
 * Release a claimed transaction (rollback when credit fails AFTER claim).
 * Without this, a failed credit leaves the tx marked processed and retry
 * would return TRANSACTION_ALREADY_PROCESSED with funds never credited.
 * @param {string} transactionId - FedaPay transaction ID
 */
export const releaseTransaction = async (transactionId) => {
  memoryProcessedTransactions.delete(transactionId);
  //
  // La suppression doit etre VERIFIEE, et rejouee.
  //
  // `sbDelete` journalisait l erreur sans la propager : la liberation
  // echouait donc EN SILENCE, la reservation restait en base, et un rejeu
  // du webhook repondait « deja traitee » — le joueur n etait JAMAIS
  // credite. L argent etait perdu, sans aucune dette visible.
  //
  // On rejoue la suppression (l echec est souvent transitoire : base
  // saturee, timeout), puis on journalise un CRITICAL avec de quoi
  // reconcilier a la main si elle echoue encore.
  if (!supabase) return;
  for (let tentative = 1; tentative <= 3; tentative += 1) {
    const ok = await sbDeleteStrict('processed_transactions', { transaction_id: transactionId });
    if (ok) return;
    if (tentative < 3) {
      await new Promise((r) => setTimeout(r, 200 * tentative));
    }
  }
  log.error('CRITICAL: libération de la reservation impossible — le credit sera bloque', {
    transactionId,
    hint: 'Rejouer le webhook après résolution, ou créditer le joueur à la main.',
  });
};

// ─── Admin 2FA Persistence ─────────────────────────────────────────────────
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
const memorySanctions = new Map();
const MAX_SANCTIONS = 200000;

/**
 * Etat de persistance des sanctions, expose dans `/api/health` comme
 * `loginLockoutPersisted`. Une table absente se voit donc SANS connexion SQL.
 * `null` = pas encore sonde.
 */
let sanctionsPersisted = null;

const normalizeSanctionRow = (row) => ({
  id: row.id,
  userId: row.user_id,
  kind: row.kind,
  reason: row.reason || '',
  note: row.note || '',
  reportId: row.report_id || null,
  issuedBy: row.issued_by,
  issuedAt: row.issued_at,
  expiresAt: row.expires_at || null,
  revokedAt: row.revoked_at || null,
  revokedBy: row.revoked_by || null,
});

/**
 * Recharge l historique de sanctions en memoire.
 *
 * Volontairement tolerant a l absence de table : au premier deploiement, ou
 * sur une base de developpement, `user_sanctions` peut ne pas exister encore.
 * Un echec ici ne doit pas empecher le serveur de demarrer — le service
 * demarre simplement SANS historique, ce qui est degrade mais lisible.
 *
 * @returns {Promise<boolean>} `true` si la table a pu etre lue
 */
export const loadSanctions = async () => {
  memorySanctions.clear();
  if (!supabase) return false;
  try {
    const rows = await sbSelect('user_sanctions');
    if (!rows) return false;
    for (const row of rows) {
      const sanction = normalizeSanctionRow(row);
      if (!memorySanctions.has(sanction.userId)) memorySanctions.set(sanction.userId, []);
      memorySanctions.get(sanction.userId).push(sanction);
    }
    return true;
  } catch (err) {
    log.warn('user_sanctions indisponible', { message: err?.message });
    return false;
  }
};

/**
 * Sanctions ACTIVES d un joueur : ni levees, ni echues.
 *
 * L expiration est evaluee a la lecture plutot que par une tache de fond : un
 * joueur ne doit pas rester banni parce qu un nettoyage n a pas tourne, et
 * l application doit etre exacte immediatement apres un redemarrage.
 *
 * @param {string} userId
 * @returns {Array<object>}
 */
export const getActiveSanctions = (userId) => {
  const list = memorySanctions.get(userId);
  if (!list) return [];
  return list.filter((s) => isSanctionActive(s));
};

/**
 * Sanction BLOQUANTE eventuelle : celle qui doit interdire au joueur de
 * rester connecte. Un avertissement ou un simple classement ne bloquent rien.
 *
 * @param {string} userId
 * @returns {object|null}
 */
export const getBlockingSanction = (userId) => {
  const active = getActiveSanctions(userId);
  // Un definitif prime sur un temporaire : c'est la sanction la plus forte.
  return (
    active.find((s) => s.kind === 'permanent_ban') ||
    active.find((s) => s.kind === 'temporary_ban') ||
    null
  );
};

/**
 * Historique complet des sanctions d un joueur, sanctions levees et echues
 * comprises. C'est la vue « dossier » du joueur.
 *
 * @param {string} userId
 * @returns {Array<object>}
 */
export const listSanctionsForUser = (userId) =>
  [...(memorySanctions.get(userId) || [])].sort((a, b) =>
    new Date(b.issuedAt).getTime() - new Date(a.issuedAt).getTime()
  );

/**
 * Applique une sanction et la persiste.
 *
 * La memoire est mise a jour AVANT l ecriture base, comme le reste du projet :
 * l application doit etre immediate, et l erreur d ecriture est remontee.
 * Une sanction en base mais absente de la memoire laisserait un joueur
 * connecté jusqu au prochain redemarrage.
 *
 * @param {object} params
 * @returns {Promise<{ ok: boolean, sanction?: object }>}
 */
export const createSanction = async ({
  userId,
  kind,
  reason = '',
  note = '',
  reportId = null,
  issuedBy,
  durationDays,
}) => {
  if (!userId || !kind || !issuedBy) return { ok: false };

  const sanction = {
    id: `SN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    userId,
    kind,
    reason,
    note,
    reportId,
    issuedBy,
    issuedAt: getNow(),
    expiresAt: computeExpiry(kind, durationDays),
    revokedAt: null,
    revokedBy: null,
  };

  if (!memorySanctions.has(userId)) memorySanctions.set(userId, []);
  const list = memorySanctions.get(userId);
  list.push(sanction);
  if (list.length > MAX_SANCTIONS) list.splice(0, list.length - MAX_SANCTIONS);

  const written = await sbUpsert('user_sanctions', {
    id: sanction.id,
    user_id: sanction.userId,
    kind: sanction.kind,
    reason: sanction.reason,
    note: sanction.note,
    report_id: sanction.reportId,
    issued_by: sanction.issuedBy,
    issued_at: sanction.issuedAt,
    expires_at: sanction.expiresAt,
    revoked_at: null,
    revoked_by: null,
  });

  if (written === false) {
    list.pop();
    return { ok: false };
  }
  return { ok: true, sanction };
};

/**
 * Vue moderation : toutes les sanctions BLOQUANTES en cours, tous joueurs
 * confondus, de la plus recente a la plus ancienne.
 *
 * C'est la vue qui permet a l admin de voir qui est actuellement banni, et
 * surtout de LEVER une sanction par erreur. Sans elle, une sanction erronee
 * n'est rattrapable que par une requete SQL manuelle — un defaut, pas un
 * choix de conception.
 *
 * @param {{ userId?: string, limit?: number }} [opts]
 * @returns {Array<object>}
 */
export const listActiveSanctions = ({ userId, limit = 200 } = {}) => {
  const out = [];
  for (const [id, list] of memorySanctions) {
    if (userId && id !== userId) continue;
    for (const sanction of list) {
      if (isSanctionActive(sanction)) out.push(sanction);
    }
  }
  return out
    .sort((a, b) => new Date(b.issuedAt).getTime() - new Date(a.issuedAt).getTime())
    .slice(0, Math.max(1, Math.min(limit, 500)));
};

/**
 * Leve une sanction. La ligne n'est jamais supprimee : c'est l'historique
 * qui fait foi.
 *
 * @param {string} sanctionId
 * @param {string} revokedBy
 * @returns {Promise<boolean>}
 */
export const revokeSanction = async (sanctionId, revokedBy) => {
  let target = null;
  for (const list of memorySanctions.values()) {
    const found = list.find((s) => s.id === sanctionId);
    if (found) { target = found; break; }
  }
  if (!target || target.revokedAt) return false;

  target.revokedAt = getNow();
  target.revokedBy = revokedBy;

  const written = await sbUpsert('user_sanctions', {
    id: target.id,
    user_id: target.userId,
    kind: target.kind,
    reason: target.reason,
    note: target.note,
    report_id: target.reportId,
    issued_by: target.issuedBy,
    issued_at: target.issuedAt,
    expires_at: target.expiresAt,
    revoked_at: target.revokedAt,
    revoked_by: target.revokedBy,
  });

  if (written === false) {
    target.revokedAt = null;
    target.revokedBy = null;
    return false;
  }
  return true;
};

/**
 * Resout un signalement : trace du traitement, puis sanction si elle est
 * demandee.
 *
 * Ordre deliberé — la sanction d'abord, le statut ensuite. Si l'ecriture du
 * statut echoue apres une sanction appliquee, l'admin voit encore le
 * signalement en attente et peut le rejouer : un doublon de sanction. Dans
 * l'ordre inverse, un statut « resolu » sans sanction appliquee serait
 * DEFINITIF et invisible : c'est le cas le plus grave, parce qu'un joueur
 * resterait impuni sans que personne ne puisse s en apercuvoir.
 *
 * La sanction etant elle-meme persistee avant le statut, un echec de cette
 * derniere ecriture laisse au moins une trace consultable dans
 * `user_sanctions`.
 *
 * @param {object} params
 * @returns {Promise<{ ok: boolean, code?: string, sanction?: object }>}
 */
export const resolveReport = async ({ reportId, resolution, adminId, note = '', durationDays }) => {
  if (!reportId || !resolution || !adminId) return { ok: false, code: 'INVALID_INPUT' };

  const rows = await sbSelect('user_reports', { id: reportId });
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { ok: false, code: 'REPORT_NOT_FOUND' };
  if (row.status && row.status !== 'pending') {
    // Deja traite : rejouer creerait une seconde sanction pour le meme
    // fait. L'idempotence est une exigence de securite ici, pas un
    // detail de confort.
    return { ok: false, code: 'ALREADY_REVIEWED' };
  }

  const finalStatus = resolution === 'dismissed' ? 'resolved' : 'resolved';
  let sanction = null;

  if (resolution !== 'dismissed') {
    const created = await createSanction({
      userId: row.target_id || (row.payload && row.payload.targetId),
      kind: resolution,
      reason: (row.payload && row.payload.reason) || row.reason || '',
      note,
      reportId,
      issuedBy: adminId,
      durationDays,
    });
    if (!created.ok) return { ok: false, code: 'SANCTION_FAILED' };
    sanction = created.sanction;
  }

  const written = await sbUpsert('user_reports', {
    id: reportId,
    reporter_id: row.reporter_id || null,
    target_id: row.target_id || null,
    reason: row.reason || null,
    status: finalStatus,
    severity: row.severity || null,
    resolution,
    sanction_id: sanction ? sanction.id : null,
    reviewed_by: adminId,
    reviewed_at: getNow(),
    payload: row.payload || null,
    created_at: row.created_at,
  });

  if (written === false) {
    return { ok: false, code: 'UPDATE_FAILED', sanction };
  }
  return { ok: true, sanction };
};

/**
 * Historique des matchs sur une periode, lu EN BASE.
 *
 * Volontairement depuis `state_snapshots` et non depuis la collection en
 * memoire : celle-ci est plafonnee a `MAX_STATE_PER_KIND` et evacue les plus
 * anciens. Un historique de trois mois deborderait, et l export serait
 * silencieusement incomplet — le pire defaut possible pour une sauvegarde.
 *
 * Le filtre porte sur `finishedAt`, puis `createdAt` : `state_snapshots`
 * n'a que `updated_at`, qui bouge a chaque ecriture. Un match de l an
 * dernier relu aujourd'hui apparaitrait dans la periode a tort.
 *
 * @param {{ from?: string, to?: string }} [opts] bornes ISO, inclusives
 * @returns {Promise<{ ok: boolean, matches: Array<object>, total: number, degraded?: boolean }>}
 */
export const exportMatchHistory = async ({ from, to } = {}) => {
  // Mode memoire : on le DIT. Un historique vide sans explication se lirait
  // comme « aucun match joue sur la periode ».
  if (!supabase) return { ok: true, matches: [], total: 0, degraded: true };

  const debut = from ? new Date(from).getTime() : null;
  const fin = to ? new Date(to).getTime() + 86_399_999 : null;

  // P2 C2 (audit-3) : le select etait lu SANS pagination — PostgREST plafonne
  // chaque reponse a 1000 lignes SANS erreur : l'export omettait les plus
  // anciens silencieusement (exactement ce que le commentaire ci-dessus veut
  // eviter). Boucle paginee identique au chargement des users (fetchAllRows,
  // PAGE_SIZE 1000, garde anti-boucle).
  const PAGE_SIZE = 1000;
  const rowsLues = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('state_snapshots')
      .select('entity_id, payload, updated_at')
      .eq('kind', 'matches')
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      log.error('Erreur d\'export de l\'historique des matchs', { message: error.message, code: error.code });
      return { ok: false, matches: [], total: 0 };
    }
    if (!data || data.length === 0) break;
    rowsLues.push(...data);
    if (data.length < PAGE_SIZE) break;
    // Garde-fou : evite une boucle infinie si l'API ignore `range`.
    if (rowsLues.length > 200_000) {
      log.error('Pagination de l\'export interrompue — table suspicieusement grande', { rows: rowsLues.length });
      break;
    }
  }

  const debutMs = Number.isFinite(debut) ? debut : null;
  const finMs = Number.isFinite(fin) ? fin : null;

  const matches = rowsLues
    .map((row) => (row.payload && typeof row.payload === 'object' ? row.payload : null))
    .filter(Boolean)
    .filter((match) => {
      // `finishedAt` decrit l evenement de jeu ; a defaut `createdAt` evite
      // de perdre un match archive jamais cloture.
      const brut = match.finishedAt || match.createdAt || match.scheduledAt;
      if (!brut) return false;
      const ts = new Date(brut).getTime();
      if (!Number.isFinite(ts)) return false;
      if (debutMs !== null && ts < debutMs) return false;
      if (finMs !== null && ts > finMs) return false;
      return true;
    })
    // Recent d abord : un export qu on ouvre doit commencer par le plus recent.
    .sort((a, b) => new Date(b.finishedAt || b.createdAt || 0).getTime() - new Date(a.finishedAt || a.createdAt || 0).getTime());

  return { ok: true, matches, total: matches.length };
};

// ─── Seed data ──────────────────────────────────────────────────────────────

/**
 * Le telephone de DEMONSTRATION du compte admin de controle.
 *
 * PIEGE : ce numero est PUBLIC — le depot est public. Il ne doit donc
 * JAMAIS recevoir d argent : tant qu il est pose sur le compte admin, un
 * retrait partirait vers un inconnu. `routes/wallet.mjs` refuse explicitement
 * de virer de l argent vers ce numero.
 */
export const DEFAULT_ADMIN_PHONE = '+2290161000001';

/**
 * Créer le compte admin de contrôle s'il n'existe pas.
 *
 * Ne doit JAMAIS faire tomber le serveur : `insertUser` applique
 * `assertStrongPassword`, donc un `ZOYD_ADMIN_PASSWORD` trop faible
 * déclenchait une promesse rejetée non gérée au boot → le process mourait
 * (FATAL "Unhandled promise rejection") et TOUTE l'API était down, avec un
 * message qui ne mentionnait pas la variable responsable.
 */
export const ensureSeedAdmin = async () => {
  // Identite du compte de controle : surchargeable par variables
  // d'environnement. Les valeurs par defaut sont DANS LE CODE, donc visibles
  // de tous (le depot est public) : `admin@zoyd.com` et `admin-zoyd-control`
  // donnaient a quiconque la cible exacte d'un compte qui deplace de l'argent
  // (award, litiges, retraits). Surcharger ces variables rend la cible
  // inconnaissable ; si elles restent sur leurs valeurs par defaut en
  // production, on le dit explicitement dans les logs.
  const seedEmail = process.env.ZOYD_ADMIN_EMAIL || 'admin@zoyd.com';
  const seedPseudo = process.env.ZOYD_ADMIN_PSEUDO || 'ZOYD Control';
  const seedId = process.env.ZOYD_ADMIN_ID || 'admin-zoyd-control';
  // Le telephone de defaut est un NUMERO PUBLIC : le depot est public, donc
  // ce numero est lisible par quiconque. S il reste pose, les retraits du
  // compte admin partiraient vers un inconnu. `routes/wallet.mjs` refuse
  // explicitement de virer de l argent vers ce numero ; l avertissement
  // ci-dessous previent l operateur de le changer.
  const seedPhone = process.env.ZOYD_ADMIN_PHONE || DEFAULT_ADMIN_PHONE;
  const usesDefaultIdentity = !process.env.ZOYD_ADMIN_EMAIL
    && !process.env.ZOYD_ADMIN_PSEUDO
    && !process.env.ZOYD_ADMIN_ID;
  const usesDefaultPhone = !process.env.ZOYD_ADMIN_PHONE;

  const adminEmail = normalizeEmailKey(seedEmail);
  for (const user of memoryUsers.values()) {
    if (normalizeEmailKey(user.email) === adminEmail) {
    if (usesDefaultIdentity && process.env.NODE_ENV === 'production') {
        log.warn('[SECURITY] Le compte admin utilise l\'identité PAR DÉFAUT (connue : dépôt public).', {
          hint: 'Renseigne ZOYD_ADMIN_EMAIL / ZOYD_ADMIN_PSEUDO / ZOYD_ADMIN_ID sur ton hébergeur.',
        });
      }
      if (usesDefaultPhone && process.env.NODE_ENV === 'production') {
        log.warn('[SECURITY] Le compte admin utilise le téléphone PAR DÉFAUT (numéro public : dépôt public).', {
          hint: 'Renseigne ZOYD_ADMIN_PHONE sur ton hébergeur. Aucun retrait ne partira vers ce numéro tant qu\'il n\'est pas changé.',
          defaultPhone: DEFAULT_ADMIN_PHONE,
        });
      }
      return;
    }
  }

  // Garde-fou : le seed ne doit JAMAIS réécrire un compte existant.
  //
  // `insertUser` fait un `sbUpsert` sur `ZOYD_ADMIN_ID`. Si ce compte existe
  // déjà — cas normal dès qu'on change `ZOYD_ADMIN_EMAIL` sans encore l'avoir
  // appliqué dans l'application — l'upsert ÉCRASE toute la ligne avec les
  // valeurs par défaut du seed : solde remis à 0, mot de passe remplacé,
  // stats et bio perdues. On s'arrête donc ici et on le dit.
  const existingById = memoryUsers.get(seedId);
  if (existingById) {
    log.error('[FATAL] Compte admin introuvable par email mais ID déjà pris — aucune écriture.', {
      hint: 'Applique le nouvel email depuis Paramètres, OU remets ZOYD_ADMIN_EMAIL sur l\'email actuel du compte. Ne surtout pas laisser cet état se prolonger.',
      idOccupedBy: normalizeEmailKey(existingById.email || ''),
      configuredEmail: seedEmail,
    });
    return;
  }

  const password = process.env.ZOYD_ADMIN_PASSWORD;
  if (!password) {
    log.error('[FATAL] ZOYD_ADMIN_PASSWORD absent — réinitialisation du compte admin impossible.');
    return;
  }

  try {
    await insertUser({
      id: seedId, role: 'admin',
      pseudo: seedPseudo, email: seedEmail, phone: seedPhone,
      password,
      gameId: 'ADMIN-ZOYD-0001', controllerType: 'touch', device: 'pc',
      levelCODM: 150, rankMJ: 'Legendary', rankBR: 'Legendary', country: 'Benin',
      walletBalance: 0, trustScore: 100,
      stats: { ...defaultStats }, progression: { level: 'PRO', xp: 20000, nextLevelXp: 20000 },
      achievements: ['Control Room'], bio: 'Compte de moderation ZOYD.',
    });
    log.warn('Admin de contrôle créé depuis ZOYD_ADMIN_PASSWORD — change ce mot de passe.');
    if (usesDefaultIdentity && process.env.NODE_ENV === 'production') {
      log.warn('[SECURITY] Ce compte utilise une identité PAR DEFAUT, connue de tous.', {
        hint: 'Fixe ZOYD_ADMIN_EMAIL / ZOYD_ADMIN_PSEUDO / ZOYD_ADMIN_ID avant le prochain redémarrage.',
      });
    }
  } catch (error) {
    // Ex. mot de passe admin trop faible. On ne coupe pas le serveur : le jeu
    // reste accessible, seul le compte de modération manque.
    log.error('[FATAL] Creation du compte admin impossible (vérifie ZOYD_ADMIN_PASSWORD).', {
      reason: error?.message,
    });
  }
};
