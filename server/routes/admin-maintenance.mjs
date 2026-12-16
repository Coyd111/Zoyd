/**
 * server/routes/admin-maintenance.mjs - Operations de maintenance admin.
 */
import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { respondJson } from '../http-utils.mjs';
import { forceReloadFromSupabase, getHealthInfo } from '../persistence.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** POST /api/admin/reload — recharge toutes les collections depuis Supabase. */
export const handleAdminReload = async ({ req, res, pathname }) => {
  if (req.method === 'POST' && pathname === '/api/admin/reload') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    log.info('Rechargement force par l\'admin depuis Supabase', { adminId: session.user.id });
    try {
      const ok = await forceReloadFromSupabase();
      const health = getHealthInfo();
      respondJson(res, 200, { ok, persistence: health });
    } catch (err) {
      log.error('Échec du rechargement par l\'admin', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors du rechargement des données.', code: 'RELOAD_ERROR' });
    }
    return true;
  }
  return false;
};
