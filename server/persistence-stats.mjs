/**
 * server/persistence-stats.mjs - Classement et statistiques derivees des comptes.
 * La Map des utilisateurs garde son proprietaire et est fournie par injection.
 */
import {
  DEFAULT_TRUST_SCORE,
  numberOr,
  sanitizeUserPayload,
} from './persistence-normalizers.mjs';
import { getStateCollection } from './persistence-state.mjs';
import { sumCommissionTransactions } from './commission-stats.mjs';

let getUsers = () => new Map();

export const configureStatsResolvers = ({ getUsers: resolver }) => {
  getUsers = resolver;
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
  const allUsers = Array.from(getUsers().values()).map(sanitizeUserPayload);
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
  const { withdrawalFees, withdrawalCount, arbiterFees } = sumCommissionTransactions(getUsers().values());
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
  for (const user of getUsers().values()) {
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
