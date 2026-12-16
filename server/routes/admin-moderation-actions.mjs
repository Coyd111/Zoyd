/**
 * server/routes/admin-moderation-actions.mjs - Ecritures de moderation admin.
 * La resolution et la levee conservent leurs traces et leurs gardes 2FA.
 */
import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { respondJson, parseRequestBody } from '../http-utils.mjs';
import { resolveReport, revokeSanction, sanitizeText } from '../persistence.mjs';
import { isSanctionKind } from '../moderation.mjs';
import { getNow } from '../utils.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** POST /api/admin/reports/:id/resolve — resout un signalement avec trace. */
export const handleAdminReportResolve = async ({ req, res, pathname }) => {
  if (req.method === 'POST' && pathname.match(/^\/api\/admin\/reports\/([^/]+)\/resolve$/)) {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    const reportId = decodeURIComponent(pathname.match(/^\/api\/admin\/reports\/([^/]+)\/resolve$/)[1]);
    try {
      const body = await parseRequestBody(req);
      const resolution = String(body?.resolution || '').trim();
      if (!isSanctionKind(resolution)) {
        respondJson(res, 400, {
          ok: false,
          error: 'Résolution inconnue.',
          code: 'INVALID_RESOLUTION',
        }, req);
        return true;
      }

      const result = await resolveReport({
        reportId,
        resolution,
        adminId: session.user.id,
        note: sanitizeText(body?.note || ''),
        durationDays: body?.durationDays,
      });

      if (!result.ok) {
        // Un signalement deja traite ne se rejoue pas : rejouer creerait une
        // seconde sanction pour le meme fait.
        const code = result.code === 'ALREADY_REVIEWED' ? 409 : result.code === 'REPORT_NOT_FOUND' ? 404 : 500;
        respondJson(res, code, {
          ok: false,
          error: code === 409
            ? 'Ce signalement a deja ete traite.'
            : code === 404
              ? 'Signalement introuvable.'
              : 'Le traitement a echoue.',
          code: result.code,
        }, req);
        return true;
      }

      respondJson(res, 200, {
        ok: true,
        reportId,
        resolution,
        status: 'resolved',
        sanction: result.sanction
          ? { id: result.sanction.id, kind: result.sanction.kind, expiresAt: result.sanction.expiresAt }
          : null,
        reviewedBy: session.user.id,
        reviewedAt: getNow(),
      }, req);
    } catch (err) {
      log.error('Échec du traitement d\'un signalement (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors du traitement du signalement.', code: 'RESOLVE_ERROR' }, req);
    }
    return true;
  }
  return false;
};

/** POST /api/admin/sanctions/:id/revoke — leve une sanction active. */
export const handleAdminSanctionRevoke = async ({ req, res, pathname }) => {
  if (req.method === 'POST' && pathname.match(/^\/api\/admin\/sanctions\/([^/]+)\/revoke$/)) {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    const sanctionId = decodeURIComponent(pathname.match(/^\/api\/admin\/sanctions\/([^/]+)\/revoke$/)[1]);
    try {
      const revoked = await revokeSanction(sanctionId, session.user.id);
      if (!revoked) {
        // 404 : sanction inconnue, ou deja levee. Dans les deux cas, ne pas
        // reecrire une trace de levee qui n existe pas.
        respondJson(res, 404, {
          ok: false,
          error: 'Sanction introuvable ou déjà levée.',
          code: 'SANCTION_NOT_FOUND',
        }, req);
        return true;
      }
      log.warn('Sanction levée (admin)', { adminId: session.user.id, sanctionId });
      respondJson(res, 200, { ok: true, sanctionId, revokedBy: session.user.id, revokedAt: getNow() }, req);
    } catch (err) {
      log.error('Échec de la levée de sanction (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors de la levée de la sanction.', code: 'REVOKE_ERROR' }, req);
    }
    return true;
  }
  return false;
};
