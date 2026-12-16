/**
 * server/routes/admin-reads.mjs - Lectures admin de moderation.
 * Chaque handler conserve l'ordre quota -> 2FA -> lecture -> reponse.
 */
import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { respondJson, parseQueryParams } from '../http-utils.mjs';
import { getUserById, listActiveSanctions, listUserReports } from '../persistence.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** GET /api/admin/reports — lecture pagee des signalements. */
export const handleAdminReportsRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/admin/reports') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const { limit, offset } = parseQueryParams(req.url);
      const status = (url.searchParams.get('status') || '').trim();
      const targetId = (url.searchParams.get('targetId') || '').trim();

      const result = await listUserReports({
        status: status || undefined,
        targetId: targetId || undefined,
        limit,
        offset,
      });

      // Erreur de base -> 503. Jamais `[]` : l admin doit pouvoir distinguer
      // « aucun signalement » de « table injoignable ».
      if (!result.ok) {
        respondJson(res, 503, {
          ok: false,
          error: 'Signalements indisponibles, réessaie dans un instant.',
          code: 'SERVER_BUSY',
        }, req);
        return true;
      }

      respondJson(res, 200, {
        ok: true,
        reports: result.reports,
        total: result.total,
        limit,
        offset,
        // Signale explicitement que la base est absente, plutot que de
        // laisser croire a une file de moderation vide.
        degraded: result.degraded === true,
      }, req);
    } catch (err) {
      log.error('Échec de lecture des signalements (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors de la lecture des signalements.', code: 'REPORTS_ERROR' }, req);
    }
    return true;
  }
  return false;
};

/** GET /api/admin/sanctions — lecture des sanctions actives. */
export const handleAdminSanctionsRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/admin/sanctions') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const userId = (url.searchParams.get('userId') || '').trim();
      const { limit } = parseQueryParams(req.url);
      const sanctions = listActiveSanctions({ userId: userId || undefined, limit });
      // Le pseudo est resolu cote serveur : la sanction stocke un identifiant,
      // et une liste de UUID sans nom serait illisible a l'ecran.
      respondJson(res, 200, {
        ok: true,
        sanctions: sanctions.map((s) => {
          const target = getUserById(s.userId);
          return {
            ...s,
            targetPseudo: target ? target.pseudo : '',
          };
        }),
        limit,
      }, req);
    } catch (err) {
      log.error('Échec de lecture des sanctions (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors de la lecture des sanctions.', code: 'SANCTIONS_ERROR' }, req);
    }
    return true;
  }
  return false;
};
