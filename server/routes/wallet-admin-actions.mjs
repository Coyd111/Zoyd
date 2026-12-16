/**
 * server/routes/wallet-admin-actions.mjs - Credits admin du portefeuille.
 */
import { getClientIp, rateLimitGuard, getPeerAddress } from '../rate-limiter.mjs';
import { parseRequestBody, respondJson, respondMappedError } from '../http-utils.mjs';
import { getUserById } from '../persistence.mjs';
import { depositToWallet } from '../wallet-engine.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { withWalletMutex } from '../mutex.mjs';

/** POST /api/wallet/deposit — credit admin sous 2FA et mutex wallet. */
export const handleWalletDeposit = async ({ req, res, pathname }) => {
  if (req.method === 'POST' && pathname === '/api/wallet/deposit') {
    // Deposit endpoint admin-only (deposits go through /api/wallet/verify-fedapay in production).
    // requireAdmin2fa repond LUI-MEME (401/403 + code) : ne pas re-repondre
    // derriere, sinon double ecriture d'en-tetes, avalee en ERR_HTTP_HEADERS_SENT.
    const adminSession = requireAdmin2fa(req, res);
    if (!adminSession) { return true; }
    if (!rateLimitGuard(res, getClientIp(req), 'wallet', getPeerAddress(req))) { return true; }
    let body;
    try {
      body = await parseRequestBody(req);
    } catch {
      respondJson(res, 400, { ok: false, error: 'Corps de requête invalide.', code: 'INVALID_JSON' });
      return true;
    }
    if (typeof body.amount !== 'number' || !Number.isFinite(body.amount) || body.amount <= 0 || body.amount > 5_000_000) {
      respondJson(res, 400, { ok: false, error: 'Montant invalide (max 5 000 000 ZC).', code: 'INVALID_AMOUNT' });
      return true;
    }
    if (!body.userId) {
      respondJson(res, 400, { ok: false, error: 'userId requis.', code: 'INVALID_JSON' });
      return true;
    }

    try { await withWalletMutex(body.userId, async () => {
      const wallet = await depositToWallet(body.userId, body.amount, body.method || 'admin-credit');
      const user = getUserById(body.userId);
      respondJson(res, 200, { ok: true, wallet, user });
    }); } catch (error) {
      respondMappedError(res, error);
    }
    return true;
  }
  return false;
};
