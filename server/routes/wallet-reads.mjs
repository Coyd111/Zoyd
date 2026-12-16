/**
 * server/routes/wallet-reads.mjs - Lectures du portefeuille joueur.
 * Les ordres de gardes historiques, differents entre les deux routes, sont preserves.
 */
import { getClientIp, rateLimitGuard, getPeerAddress } from '../rate-limiter.mjs';
import {
  getAuthenticatedAppSession,
  paginate,
  parseQueryParams,
  respondJson,
  respondMappedError,
} from '../http-utils.mjs';
import { getUserById } from '../persistence.mjs';
import {
  MIN_WITHDRAWAL_ZC,
  WITHDRAWAL_FEE_RATE,
  MAX_WITHDRAWAL_DAILY_ZC,
  MAX_WITHDRAWAL_AMOUNT_ZC,
  getWindowedWithdrawalTotal,
  getServerWallet,
} from '../wallet-engine.mjs';

/** GET /api/wallet/history — quota avant session, comme la route historique. */
export const handleWalletHistoryRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/wallet/history') {
    if (!rateLimitGuard(res, getClientIp(req), 'default', getPeerAddress(req))) { return true; }
    const session = getAuthenticatedAppSession(req);
    if (!session) { respondJson(res, 401, { ok: false, error: 'Session joueur requise.', code: 'AUTH_REQUIRED' }); return true; }
    try {
      const wallet = getServerWallet(session.user.id);
      const { limit, offset } = parseQueryParams(req.url);
      const all = wallet.transactions || [];
      const { items: transactions, hasMore } = paginate(all, { limit: Math.min(limit, 200), offset });
      respondJson(res, 200, { ok: true, transactions, hasMore });
    } catch (error) {
      respondMappedError(res, error);
    }
    return true;
  }
  return false;
};

/** GET /api/wallet/me — session avant quota, comme la route historique. */
export const handleWalletMeRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/wallet/me') {
    const session = getAuthenticatedAppSession(req);
    if (!session) {
      respondJson(res, 401, { ok: false, error: 'Session joueur requise.', code: 'AUTH_REQUIRED' });
      return true;
    }
    if (!rateLimitGuard(res, getClientIp(req), 'default', getPeerAddress(req))) { return true; }
    try {
      const user = getUserById(session.user.id);
      const wallet = user?.wallet || getServerWallet(session.user.id);
      respondJson(res, 200, {
        ok: true,
        wallet,
        user,
        // Politique de retrait publiee par le serveur : le front ne doit plus
        // coder `0.02` en dur (il l'avait en dur a deux endroits, et la
        // notification « X net » etait recalculee localement).
        withdrawal: {
          feeRate: WITHDRAWAL_FEE_RATE,
          minAmount: MIN_WITHDRAWAL_ZC,
          // Le plafond REEL d'un retrait AUJOURD'HUI : le plus petit entre le
          // plafond du prestataire et ce qu'il reste du cumul journalier.
          // Publier le seul plafond du prestataire annoncait un maximum
          // inatteignable (le cumul de 24 h plafonne a 50 000).
          maxAmount: Math.min(
            MAX_WITHDRAWAL_AMOUNT_ZC,
            Math.max(0, MAX_WITHDRAWAL_DAILY_ZC - getWindowedWithdrawalTotal(wallet)),
          ),
          // Publie pour que le front affiche la regle au lieu de decouvrir le refus.
          dailyLimit: MAX_WITHDRAWAL_DAILY_ZC,
          dailyWindowHours: 24,
          // Ce qui RESTE du plafond : le cumul deja retires (getWindowed
          // WithdrawalTotal), soustrait de la limite journaliere. Publier le
          // cumul brut sous ce nom faisait lire 200 sur un plafond de 50 000.
          remainingToday: Math.max(0, MAX_WITHDRAWAL_DAILY_ZC - getWindowedWithdrawalTotal(wallet)),
        },
      });
    } catch (error) {
      respondJson(res, 500, { ok: false, error: 'Erreur lors du chargement du wallet.', code: 'LOAD_ERROR' });
    }
    return true;
  }
  return false;
};
