/**
 * server/persistence-bootstrap.mjs - Chargement, rechargement, sante et maintenance.
 * Les agregats sont composes ici directement, jamais via la facade publique.
 */
import { Mutex } from 'async-mutex';
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { roundAmount } from './utils.mjs';
import {
  clearUserCollections,
  getAdminIds,
  getUserRevisionSupported,
  getUsers,
  hydrateUserCollections,
  occSupporte,
} from './persistence-users.mjs';
import { ensureSeedAdmin } from './persistence-admin-seed.mjs';
import {
  clearSessionCollections,
  cleanupExpiredSessions,
  hydrateSessionCollections,
} from './persistence-sessions.mjs';
import {
  clearChatCollections,
  ensureGlobalChatChannel,
  getChatMemoryStats,
  hydrateChatCollections,
} from './persistence-chat.mjs';
import {
  clearNotificationCollections,
  hydrateNotificationCollections,
  purgeNotificationsForMemoryCleanupTimer,
} from './persistence-notifications.mjs';
import {
  clearSocialCollections,
  hydrateSocialCollections,
  purgeFriendRequestsForMemoryCleanupTimer,
} from './persistence-social.mjs';
import { clearPushSubscriptions, hydratePushSubscriptions } from './persistence-push.mjs';
import {
  clearProcessedTransactions,
  hydrateProcessedTransactions,
} from './persistence-transactions.mjs';
import {
  clearLoginAttempts,
  getLoginAttemptsHealth,
  probeLoginAttemptsTable,
  purgeStaleLoginAttempts,
} from './persistence-login-attempts.mjs';
import { getAdminTotpHealth, probeAdminTotpTable } from './persistence-admin-2fa.mjs';
import { getSanctionsPersisted, loadSanctions } from './persistence-moderation.mjs';
import {
  clearStateCollections,
  configureStateWriteFailureHandler,
  getStateCollectionCounts,
  getStateEvictions,
  getStateLoadError,
  getStateRevisionSupported,
  getStateRevisions,
  getSnapshotsInMemoryCount,
  hydrateStateSnapshots,
  isReloadInProgress,
  isStateTrusted,
  occStateSupporte,
  setReloadInProgress,
  setStateLoadError,
  setStateTrustedPourTest,
  splitPendingDebts,
} from './persistence-state.mjs';
import { INSTANCE_ID } from './instance-id.mjs';
import { getCronLeaseHealth } from './cron-lease.mjs';
import { getCronLeaseAuditHealth, getCronLeaseAuditPurgeHealth } from './cron-lease-audit.mjs';

const log = createLogger('persistence');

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
    setStateTrustedPourTest(true); // mode mémoire : la base EST l'état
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
    hydrateUserCollections(users);
    log.info('Users loaded', { count: getUsers().size });

    // Auth sessions et realtime sessions, avec filiation et borne absolue.
    const authSessions = await fetchAllRows('auth_sessions');
    const rtSessions = await fetchAllRows('realtime_sessions');
    hydrateSessionCollections({ authSessions, rtSessions });

    // Chat channels et messages (bornés : 5000 plus récents)
    const channels = await fetchAllRows('chat_channels');
    const messages = await fetchAllRows('chat_messages', (q) =>
      q.order('created_at', { ascending: false }).limit(5000)
    );
    hydrateChatCollections({ channels, messages });

    // State snapshots (populate both old flat map and new per-kind map)
    const snapshots = await fetchAllRows('state_snapshots');
    hydrateStateSnapshots(snapshots);

    // Friend requests, friendships (avec index) et blocages (avec index)
    const friendReqs = await fetchAllRows('friend_requests');
    const friendships = await fetchAllRows('friendships');
    const blocks = await fetchAllRows('user_blocks');
    hydrateSocialCollections({ friendReqs, friendships, blocks });

    // Notifications (populate both map and per-user unread index)
    const notifs = await fetchAllRows('user_notifications', (q) =>
      q.order('created_at', { ascending: false }).limit(5000)
    );
    hydrateNotificationCollections(notifs);

    // Push subscriptions
    const subs = await fetchAllRows('push_subscriptions');
    hydratePushSubscriptions(subs);

    // Processed transactions (FedaPay idempotency)
    const processed = await fetchAllRows('processed_transactions', (q) => q.select('transaction_id'));
    hydrateProcessedTransactions(processed);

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
    const sanctionsPersisted = await loadSanctions();
    if (!sanctionsPersisted) {
      log.warn('user_sanctions non chargé : les bannissements ne survivront pas au redémarrage');
    }

    log.info('Loaded from Supabase', { durationMs: Date.now() - t0, users: getUsers().size, channels: getChatMemoryStats().messageChannels || getChatMemoryStats().channels, snapshots: getSnapshotsInMemoryCount() });
  } catch (err) {
    // Un échec de table NE doit pas laisser le serveur démarrer « à moitié » :
    // les kinds non chargés renverraient [] et le premier replaceStateCollection
    // purgerait la table correspondante en base.
    log.error('Erreur de chargement depuis Supabase', { message: err.message, stack: err.stack });
    setStateLoadError(err.message);
    setStateTrustedPourTest(false);
    return false;
  }

  // ensureSeedAdmin / ensureGlobalChatChannel doivent tourner même après un load
  // raté, sinon le `return false` court-circuite le seed et l'admin n'existe
  // pas en mémoire (modération inaccessible jusqu'au redémarrage).
  await ensureSeedAdmin();
  ensureGlobalChatChannel();
  // Une base vide est un état LÉGITIME (fresh deploy) : on ne se base pas sur
  // getUsers().size, sinon 3 tentatives (9 s) pour rien + un log CRITICAL
  // faux positif. Ce qui compte, c'est qu'aucune exception n'a été levée.
  setStateLoadError(null);
  setStateTrustedPourTest(true);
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
  if (stateRecoveryTimer || isReloadInProgress()) return;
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
  setStateLoadError(`Ecriture impossible : ${error?.message || String(error)}`);
  log.error('Écriture d\'état impossible', {
    message: error?.message || String(error),
    consecutiveFailures: stateWriteFailures,
  });
  if (stateWriteFailures >= 3) scheduleStateRecovery();
};

configureStateWriteFailureHandler({ markStateWriteFailure });

/** Vider tous les caches mémoire (avant un (re)chargement complet). */
const clearAllMemoryCaches = () => {
  clearUserCollections();
  clearSessionCollections();
  clearChatCollections();
  clearStateCollections();
  clearSocialCollections();
  clearNotificationCollections();
  clearProcessedTransactions();
  clearPushSubscriptions();
  clearLoginAttempts();
};

/**
 * Force a full reload from Supabase, clearing all in-memory caches first.
 * Mutex-protected: only one reload can run at a time.
 * @returns {Promise<boolean>} True if reload succeeded
 */
export const forceReloadFromSupabase = async () => {
  const release = await reloadMutex.acquire();
  setReloadInProgress(true);
  log.warn('Rechargement forcé — les opérations en cours peuvent voir des données périmées');
  try {
    clearAllMemoryCaches();
    const ok = await loadFromSupabase();
    return ok;
  } finally {
    setReloadInProgress(false);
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
  stateTrusted: isStateTrusted(),
  stateLoadError: getStateLoadError(),
  usersInMemory: getUsers().size,
  adminsInMemory: getAdminIds().length,
  channelsInMemory: getChatMemoryStats().channels,
  snapshotsInMemory: getSnapshotsInMemoryCount(),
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
  loginLockoutPersisted: getLoginAttemptsHealth().persisted,
  // true = la colonne OCC existe, les ecritures sont conditionnelles.
  // false = elle est absente : les ecritures deviennent inconditionnelles et
  // la fenetre multi-instance s'ouvre. null = pas encore sonde.
  occRevisionColumn: getUserRevisionSupported(),
  // true = la colonne `state_snapshots.revision` existe, les écritures
  // d'entités sont conditionnelles (CAS). false = absente (migration
  // `supabase/migrate-state-revision.sql` non jouée) : écritures
  // inconditionnelles + fenêtre multi-instance ouverte sur les
  // collections. null = pas encore sonde.
  stateRevisionColumn: getStateRevisionSupported(),
  // false = les secrets 2FA des admins ne survivent PAS a un redemarrage tant
  // que la table `admin_2fa_secrets` manque. null = pas encore sonde. Miroir
  // de `loginLockoutPersisted` : cf. 03-securite.md 16.9 — l'ecriture du
  // secret peut echouer en silence et le Map recharge vide verrouille
  // l'admin hors des routes sensibles au redemarrage.
  adminTotpPersisted: getAdminTotpHealth().persisted,
  adminTotpError: getAdminTotpHealth().error,
  // true = la table `user_sanctions` est lisible : les bannissements
  // survivent au redemarrage. false = absente ; null = pas encore sonde.
  sanctionsPersisted: getSanctionsPersisted(),
  loginAttemptRows: getLoginAttemptsHealth().rows,
  loginAttemptError: getLoginAttemptsHealth().error,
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
    const stateCounts = getStateCollectionCounts();
    const stateMismatches = [];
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
        const evincees = getStateEvictions().get(kind) || 0;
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
      for (const [key, revision] of getStateRevisions()) {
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
    for (const [userId, user] of getUsers()) {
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

    const memoryCount = getUsers().size;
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
// P9 C6 (audit-3) : ce timer demarrait a l'IMPORT du module — chaque
// import creait un timer vivant, y compris dans les tests qui n'en veulent
// pas. Il demarre maintenant EXPLICITEMENT au lancement du serveur
// (startMemoryCleanupTimer, appele par realtime-server a cote de
// initCronJobs), et `.unref()` garantit qu'il ne tient pas un process en
// vie.
export const startMemoryCleanupTimer = () => setInterval(() => {
  cleanupExpiredSessions();

  // Purge des verrous de connexion expires (une table qui ne fait que
  // grossir n'a pas de securite en memoire, elle en consomme).
  purgeStaleLoginAttempts();

  // Purge old friend requests (>30 days)
  const cutoff30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  purgeFriendRequestsForMemoryCleanupTimer(cutoff30d);

  // Purge old notifications (>30 days, already read)
  purgeNotificationsForMemoryCleanupTimer(cutoff30d);
}, 5 * 60 * 1000).unref();

/**
 * Create an auth session with a 6-hour TTL. Persists to memory and Supabase.
 * @param {string} userId - User UUID
 * @returns {{ token: string, userId: string, expiresAt: string, user: object }}
 */
