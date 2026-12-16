/**
 * server/persistence-auth-flows.mjs - Credentials, activation et recuperation.
 * Les profils restent dans le compte utilisateur et sont resolus par injection.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { createLogger } from './logger.mjs';
import { getNow, makeError } from './utils.mjs';
import { OCC_OK } from './persistence-occ.mjs';
import { normalizeEmailKey, normalizeGameIdKey, normalizePhoneKey, normalizePseudoKey, sanitizeUserPayload } from './persistence-normalizers.mjs';
import { withUserMutex } from './mutex.mjs';
import { deleteRealtimeSessionsForUser, revokeAuthSessionsForUser } from './persistence-sessions.mjs';
import { clearLoginAttempt, DUMMY_LOGIN_KEY, LOCKOUT_DURATION_MS, MAX_LOGIN_ATTEMPTS, readLoginAttempt, setLoginAttempt, writeLoginAttempt } from './persistence-login-attempts.mjs';

const scryptAsync = promisify(crypto.scrypt);
const log = createLogger('persistence');
let getUsers = () => new Map();
let ecrireUserRow = async () => { throw new Error('ecrireUserRow non configure'); };

export const configureAuthFlowResolvers = (resolvers) => {
  getUsers = resolvers.getUsers;
  ecrireUserRow = resolvers.ecrireUserRow;
};

export const deleteActivationForEmail = (email) => memoryActivationCodes.delete(email);
export const deletePasswordResetForUser = (userId) => memoryPasswordResetCodes.delete(userId);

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
    setLoginAttempt(lookupKey, next);
    writeLoginAttempt(lookupKey, next);
    throw makeError('INVALID_CREDENTIALS', 'Identifiants invalides.');
  }

  // Connexion reussie : le compteur retombe a zero.
  clearLoginAttempt(lookupKey);

  const user = getUsers().get(userId);
  if (!user) throw makeError('INVALID_CREDENTIALS', 'Identifiants invalides.');
  if (user.isActive === false) {
    throw makeError('ACCOUNT_NOT_ACTIVATED', 'Activez votre compte via le code envoyé par email.');
  }

  return sanitizeUserPayload(user);
};

// Password hash lookup: identifier -> [userId, hash]
const DUMMY_PASSWORD_HASH = `${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(64).toString('hex')}`;
const memoryPasswordHashes = new Map();
export const storePasswordHash = (userId, passwordHash, pseudo, email, phone) => {
  memoryPasswordHashes.set(userId, [userId, passwordHash]);
  if (pseudo) memoryPasswordHashes.set(normalizePseudoKey(pseudo), [userId, passwordHash]);
  if (email) memoryPasswordHashes.set(normalizeEmailKey(email), [userId, passwordHash]);
  if (phone) memoryPasswordHashes.set(normalizePhoneKey(phone), [userId, passwordHash]);
};

export const updatePasswordHash = async (userId, newHash) => {
  const user = getUsers().get(userId);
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
  const user = userId ? getUsers().get(userId) : null;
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
  const user = userId ? getUsers().get(userId) : null;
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
    const current = getUsers().get(userId);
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
          getUsers().set(userId, rafraichi);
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
  if (!userId || !getUsers().get(userId)) return { found: false };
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

export { memoryPasswordHashes };
