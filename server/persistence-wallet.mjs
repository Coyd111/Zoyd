/**
 * server/persistence-wallet.mjs - Snapshots wallet, notifications et idempotence.
 * Les comptes restent dans persistence-users.mjs et sont resolus par injection.
 */
import { createLogger } from './logger.mjs';
import { getNow, roundAmount } from './utils.mjs';
import { normalizeWalletSnapshot } from './persistence-normalizers.mjs';
import { MAX_TRACKED_WITHDRAWAL_KEYS, MAX_TRACKED_WINNINGS_KEYS } from './persistence-limits.mjs';

const log = createLogger('persistence');
const defaultWallet = {
  cashBalance: 0, bonusBalance: 0, lockedBalance: 0, pendingWinnings: 0,
  lockedEntries: {}, transactions: [],
};
let getUserById = () => null;
let updateUserAccount = async () => null;
let getUsers = () => new Map();

export const configureWalletResolvers = (resolvers) => {
  getUserById = resolvers.getUserById;
  updateUserAccount = resolvers.updateUserAccount;
  getUsers = resolvers.getUsers;
};

export { defaultWallet };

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
  const file = getUsers().get(userId)?.wallet?.payoutsEnAttente;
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
    const stocke = getUsers().get(userId)?.wallet?.withdrawalKeys;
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
  const user = getUsers().get(userId);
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
export const listUserIds = () => Array.from(getUsers().keys());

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
  for (const [userId, user] of getUsers().entries()) {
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
const WINNINGS_TX_TYPES = new Set(['prize_win', 'arbitration_fee']);

const getWinningsKeys = (userId) => {
  if (!memoryWinningsKeys.has(userId)) {
    // Reconstruction depuis le portefeuille : c'est la source de verite.
    // SANS cette reconstruction, une entree evincee du cache repartirait
    // d'un Set VIDE : le gain serait recreditable. C'est l'equivalent du
    // `hydrateWinningsKeys` pour un joueur precis.
    const stocke = getUsers().get(userId)?.wallet?.winningsKeys;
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
  for (const [userId, user] of getUsers().entries()) {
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
