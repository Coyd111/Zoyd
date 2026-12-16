/**
 * server/routes/admin.mjs - Domaine ADMINISTRATION : rechargement force de la
 * base, commissions ZOYD, file de moderation des signalements, sanctions,
 * export de l'historique des matchs, configuration de la 2FA, attribution de
 * match, cloture de litige, annulation de match.
 *
 * Renvoie `true` des qu'il a ecrit la reponse, `false` sinon.
 *
 * Ordre des gardes : rate limit (`admin`) -> `requireAdmin2fa` (ou
 * `requireAdmin` sur les seules routes 2FA) -> lecture du corps -> moteur ->
 * `saveMatches` -> reponse. Le rate limit passe AVANT le garde 2FA : le
 * quota doit proteger le garde, pas l'inverse.
 *
 * INVARIANT : toute operation financiere ou de moderation exige la 2FA
 *   (`requireAdmin2fa`). Seul le trio status / setup / enable / verify de la
 *   2FA utilise `requireAdmin`.
 * INVARIANT : l'attribution d'un match se fait en DEUX PHASES :
 *   `deferSettlement: true` persiste le resultat avec `payoutDistributed`
 *   a `'pending'`, puis `settlePendingMatchResult` verse. Crediter avant
 *   l'ecriture laissait l'argent parti sans trace.
 * INVARIANT : la cloture d'un litige exige une action EXPLICITE (`settle` ou
 *   `refund`) : sans elle la cagnotte restait gelee pour toujours.
 * INVARIANT : l'export et la lecture des signalements repondent 503
 *   (`SERVER_BUSY`) quand la base est absente : une liste vide se lirait
 *   comme "aucun match" ou "aucune file de moderation".
 * INVARIANT : la resolution d'un signalement porte une TRACE (qui a tranche,
 *   quand, avec quoi) : un signalement traite sans trace ne vaut rien en cas
 *   de contestation.
 * PIEGE : le CSV est echappe (`csvCell`) et prefixe d'un BOM UTF-8 : sans
 *   BOM, Excel casse les accents et le fichier parait corrupt.
 * PIEGE : l'installation de la 2FA exige le mot de passe admin : le garde
 *   anti-takeover repose sur un secret en base, pas seulement en memoire.
 * PIEGE : re-enroller une 2FA ACTIVE est refuse (409 `2FA_ALREADY_ENABLED`).
 * PIEGE : `markAdmin2faVerified` agit sur la session STOCKEE : muter la
 *   copie renvoyee par `getAuthSession` n'a aucun effet.
 * PIEGE : la fenetre TOTP est de 30 s : l'interface doit afficher le temps
 *   restant.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Routes d'administration (/api/admin/*).
//
// EXTRAIT DE `realtime-server.mjs` SANS MODIFICATION DE LOGIQUE. Le bloc
// original (lignes 2751-2998) est reproduit tel quel ; seule la frontière de
// la fonction change. `handleAdminRoutes` renvoie `true` quand elle a traité
// la requête, ce qui remplace les `return;` de fin de bloc.
//
// L'ordre des routes est préservé : l'appelant les invoque exactement à la
// place qu'occupait le bloc, donc aucun test de route ne peut changer de
// réponse.
//
// Toute opération financière passe par `requireAdmin2fa` : c'est la garantie
// principale de ce fichier, et elle est vérifiée par les E2E admin.
// ─────────────────────────────────────────────────────────────────────────────
import { getHealthInfo } from '../persistence.mjs';
import { supabase } from '../supabase.mjs';
import { handleAdminReportsRead, handleAdminSanctionsRead } from './admin-reads.mjs';
import { handleAdminReportResolve, handleAdminSanctionRevoke } from './admin-moderation-actions.mjs';
import { handleAdminReload } from './admin-maintenance.mjs';
import { handleAdminCronLeasesRead } from './admin-cron-leases.mjs';
import { handleAdminTwoFactorRoutes } from './admin-two-factor.mjs';
import {
  handleAdminMatchAward,
  handleAdminMatchCancel,
  handleAdminMatchResolveDispute,
} from './admin-match-actions.mjs';
import {
  handleAdminCommissionsRead,
  handleAdminFinanceDebtsRead,
  handleAdminMatchesExportRead,
} from './admin-finance-reads.mjs';

export { buildMatchesCsv } from '../matches-csv.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Etat PERSISTE de la 2FA admin — la source de verite anti-takeover.
//
// Pourquoi une lecture directe de la base
// ----------------------------------------
// Le garde anti-takeover de `/api/admin/2fa/setup` lisait `adminTotpSecrets`,
// une Map EN MEMOIRE. Or `loadAdminTotpSecrets` (persistence.mjs) avale
// toutes ses erreurs et SAUTE les lignes indechiffrables : table
// `admin_2fa_secrets` absente, requete en echec, ou `ZOYD_2FA_ENC_KEY`
// absente/erronee suffisent a laisser la Map VIDE.
//
// Une Map vide ne distingue pas « aucun admin n'a de 2FA » de « les secrets
// ont ete perdus ». Le garde ne se declenchait donc pas (`existing` valait
// `undefined`, pas `enabled`), le serveur generait un secret NEUF et le
// renvoyait EN CLAIR dans `otpauthUrl`. Concretement : un attaquant ayant le
// mot de passe admin — mais pas le TOTP — s'auto-enrolait, puis pilotait
// `/api/admin/commissions`, `/api/wallet/deposit`,
// `/api/admin/matches/:id/award` et `/api/leagues/:id/final-results` :
// l'argent des joueurs.
//
// La LIGNE PERSISTEE, elle, dit si ce compte a une 2FA active, meme quand la
// Map memoire ne sait plus la lire. C'est elle qui fait foi.
//
// PIEGE : cette lecture est un acces BASE dans une route — inhabituel, mais
//   deliberé : c'est la seule source qui ne peut pas mentir. Le reste du
//   fichier lit la memoire, qui est un cache, et un cache peut etre vide pour
//   une raison qui n'a rien a voir avec l'etat reel des comptes.
// PIEGE : `enabled` est un BOOLEEN. Une ligne `enabled = false` veut dire
//   « enrolement en cours », pas « 2FA active » : la reponse n'est pas
//   interchangeable avec l'absence de ligne.
// ─────────────────────────────────────────────────────────────────────────────

/** Colonnes lues : ni le secret, ni sa version chiffree. */
const COLONNES_2FA = 'user_id, enabled';

/**
 * Etat persiste de la 2FA d'UN compte admin.
 *
 * @param {string} adminId
 * @returns {Promise<{status: 'memory-only'|'present'|'absent'|'unavailable', enabled: boolean, error: string|null}>}
 *   - `memory-only`  : aucune base configuree — la Map memoire est la seule
 *                      source (mode memoire / developpement).
 *   - `present`      : une ligne existe pour ce compte.
 *   - `absent`       : la table a ete lue, aucune ligne pour ce compte.
 *   - `unavailable`  : la table n'a pas PU etre lue. On ne peut alors rien
 *                      prouver : c'est le cas qui interdit l'enrolement.
 */
export const readPersistedAdmin2fa = async (adminId) => {
  if (!supabase) return { status: 'memory-only', enabled: false, error: null };
  try {
    const { data, error } = await supabase
      .from('admin_2fa_secrets')
      .select(COLONNES_2FA)
      .eq('user_id', adminId)
      .limit(1);
    if (error) return { status: 'unavailable', enabled: false, error: error.message || 'lecture impossible' };
    const ligne = Array.isArray(data) ? data[0] : null;
    if (!ligne) return { status: 'absent', enabled: false, error: null };
    return { status: 'present', enabled: ligne.enabled === true, error: null };
  } catch (err) {
    return { status: 'unavailable', enabled: false, error: err?.message || 'lecture impossible' };
  }
};

/**
 * Toutes les lignes `admin_2fa_secrets` (user_id + enabled uniquement).
 *
 * @returns {Promise<{status: 'memory-only'|'present'|'unavailable', rows: Array<{user_id: string, enabled: boolean}>, error: string|null}>}
 */
export const readPersistedAdmin2faRows = async () => {
  if (!supabase) return { status: 'memory-only', rows: [], error: null };
  try {
    const { data, error } = await supabase.from('admin_2fa_secrets').select(COLONNES_2FA);
    if (error) return { status: 'unavailable', rows: [], error: error.message || 'lecture impossible' };
    return { status: 'present', rows: Array.isArray(data) ? data : [], error: null };
  } catch (err) {
    return { status: 'unavailable', rows: [], error: err?.message || 'lecture impossible' };
  }
};

/**
 * Audit du magasin des secrets 2FA — le signal de demarrage.
 *
 * `loadedCount` = nombre de secrets effectivement dechiffres au chargement.
 * On le compare aux lignes PERSISTEES : l'ecart, c'est exactement la
 * population de comptes dont la 2FA existe en base mais n'est plus lisible
 * (cle de chiffrement absente/erronee, ligne alteree). Ces comptes sont, pour
 * un attaquant qui n'a que le mot de passe, a une echelle du controle
 * financier complet.
 *
 * `fatal` = le serveur ne doit PAS demarrer dans cet etat : des secrets
 * existent et AUCUN n'a pu etre lu. On prefere un serveur qui ne demarre pas
 * a un serveur qui pretend proteger l'argent.
 *
 * @param {{ loadedCount: number }} params
 * @returns {Promise<{fatal: boolean, warning: boolean, reason: string, adminsInMemory: number, loadedCount: number, persistedRows: number|null, adminTotpPersisted: boolean|null, adminTotpError: string|null, storeStatus: string, storeError: string|null}>}
 */
export const auditAdmin2faStore = async ({ loadedCount }) => {
  const health = getHealthInfo();
  const store = await readPersistedAdmin2faRows();
  const base = {
    adminsInMemory: health.adminsInMemory || 0,
    loadedCount,
    persistedRows: store.status === 'present' ? store.rows.length : null,
    adminTotpPersisted: health.adminTotpPersisted,
    adminTotpError: health.adminTotpError || null,
    storeStatus: store.status,
    storeError: store.error || null,
  };
  if (store.status === 'memory-only') {
    // Aucune base : le secret ne vit que dans le processus. Rien n'a pu etre
    // perdu, donc rien n'a a etre signale.
    return { ...base, fatal: false, warning: false, reason: 'memory-only' };
  }
  if (store.status === 'unavailable') {
    // Table illisible : on ne peut pas prouver que les comptes admin n'ont
    // pas de 2FA. L'enrolement est refuse par la route (fail-closed) ; le
    // serveur demarre quand meme — les joueurs continue de jouer — mais
    // l'etat est signale.
    return { ...base, fatal: false, warning: true, reason: 'store-unreadable' };
  }
  const rows = store.rows.length;
  if (rows === 0) {
    // Aucun secret persiste : rien n'a pu etre perdu.
    return { ...base, fatal: false, warning: false, reason: 'no-persisted-secret' };
  }
  if (loadedCount === 0) {
    // Des secrets EXISTENT en base et AUCUN n'a pu etre lu : la cle de
    // chiffrement est absente ou erronee. Tous les comptes admin concernes
    // sont a un mot de passe vole d'un acces financier complet.
    return { ...base, fatal: true, warning: true, reason: 'persisted-secrets-unreadable' };
  }
  if (loadedCount < rows) {
    // Chargement PARTIEL : certains comptes ont une 2FA persistee illisible.
    // La route refuse leur re-enrolement ; on le signale sans couper le
    // service.
    return { ...base, fatal: false, warning: true, reason: 'partial-load' };
  }
  return { ...base, fatal: false, warning: false, reason: 'ok' };
};

/**
 * Traite les routes `/api/admin/*`.
 *
 * @param {object} ctx
 * @param {import('node:http').IncomingMessage} ctx.req
 * @param {import('node:http').ServerResponse} ctx.res
 * @param {string} ctx.pathname
 * @param {object} ctx.io - instance Socket.IO (pour rediffuser les matchs)
 * @returns {Promise<boolean>} `true` si la requête a été traitée
 */
export const handleAdminRoutes = async ({ req, res, pathname, io }) => {
  // Admin: force reload all data from Supabase
  if (await handleAdminReload({ req, res, pathname })) return true;

  // Admin: commissions ZOYD encaissees (frais de retrait + arbitrages).
  // Donnee financiere sensible -> 2FA obligatoire, comme les autres operations
  // financieres. `/api/stats` reste public et ne l'expose PAS.
  if (await handleAdminCommissionsRead({ req, res, pathname })) return true;

  // Historique durable des baux de cron (GET strict, 2FA obligatoire).
  if (await handleAdminCronLeasesRead({ req, res, pathname })) return true;

  // P0 observabilite argent : dettes ACTIONNABLES (ids + montants + age).
  // Donnee financiere sensible -> 2FA obligatoire. Trie par anciennete
  // decroissante : la plus vieille dette premier. `type` filtre en query.
  if (await handleAdminFinanceDebtsRead({ req, res, pathname })) return true;

  // Signalements de joueurs — LECTURE SEULE.
  //
  // Ces lignes etaient ecrites depuis le debut, mais rien ne les relisait :
  // le tableau de bord n'affichait que les signalements faits dans le
  // navigateur courant. Un admin qui ouvrait son tableau de bord ailleurs, ou
  // apres un rechargement, n'en voyait aucun. Cette route ferme la boucle.
  //
  // 2FA obligatoire, comme `/api/admin/commissions` : un signalement accuse
  // une personne, et le contenu releve des identites de joueurs.
  if (await handleAdminReportsRead({ req, res, pathname })) return true;

  // Traitement d'un signalement — file d'attente de moderation.
  //
  // Chaque resolution porte une TRACE : qui a tranche (adminId), quand
  // (reviewed_at), avec quoi (resolution) et sur quelle base (report_id lie a
  // la sanction). Un signalement traite sans trace ne vaut rien en cas de
  // contestation : le joueur doit pouvoir demander le motif.
  //
  // La sanction appliquee depend de la GRAVITE, mais elle est CHOISIE par
  // l admin, pas declenchee automatiquement. Bannir sur un signalement unique
  // reviendrait a laisser n'importe quel joueur faire bannir un rival.
  if (await handleAdminReportResolve({ req, res, pathname })) return true;

  // Sanctions en cours — tous joueurs confondus.
  //
  // Cette route est le CONTRE-POIDS de `POST .../resolve`. Bannir sans
  // pouvoir lever, c'est une sanction irreversible : une erreur de
  // moderation enfermerait un joueur sans recours, et l admin n'aurait qu'une
  // requete SQL manuelle pour y remedier.
  if (await handleAdminSanctionsRead({ req, res, pathname })) return true;

  // Levee d'une sanction.
  //
  // 2FA obligatoire, comme les autres operations de moderation. Une levee
  // redonne immediateMENT la main au joueur : sa prochaine requete
  // authentifiee repartira, sans attendre une reconnexion.
  if (await handleAdminSanctionRevoke({ req, res, pathname })) return true;

  // Export de l'historique des matchs.
  //
  // Sert a la sauvegarde periodique : l'historique reste dans la base, mais
  // une base n'est pas une sauvegarde tant que personne n'a produit de copie
  // a conserver ailleurs.
  //
  // 2FA obligatoire : l'export contient des cagnottes, des frais et des
  // resultats de reglement.
  //
  // CSV par defaut (ouvrable dans un tableur), JSON si `format=json` — le
  // JSON preserve la structure complete, le CSV se lit sans outil.
  if (await handleAdminMatchesExportRead({ req, res, pathname })) return true;

  if (await handleAdminTwoFactorRoutes({ req, res, pathname, readPersistedAdmin2fa })) return true;

  if (await handleAdminMatchAward({ req, res, pathname, io })) return true;

  if (await handleAdminMatchResolveDispute({ req, res, pathname, io })) return true;

  if (await handleAdminMatchCancel({ req, res, pathname, io })) return true;

  return false;
};
