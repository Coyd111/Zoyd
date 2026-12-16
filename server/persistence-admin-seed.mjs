/**
 * server/persistence-admin-seed.mjs - Creation gardee du compte admin de controle.
 */
import { createLogger } from './logger.mjs';
import { normalizeEmailKey } from './persistence-normalizers.mjs';
import { createUserAccount, defaultStats, getUsers } from './persistence-users.mjs';

const log = createLogger('persistence');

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
  for (const user of getUsers().values()) {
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
  const existingById = getUsers().get(seedId);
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
    await createUserAccount({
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
