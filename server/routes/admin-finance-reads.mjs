/**
 * server/routes/admin-finance-reads.mjs - Lectures financieres admin.
 * Aucune mutation : les gardes et les reponses restent ceux des routes historiques.
 */
import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { respondJson, parseQueryParams } from '../http-utils.mjs';
import {
  exportMatchHistory,
  getCommissionStats,
  getStateCollection,
  getUserById,
  listUserIds,
} from '../persistence.mjs';
import { collectFinanceDebts, FINANCE_STALE_MS, FINANCE_CRITICAL_MS } from '../finance-observability.mjs';
import { getNow } from '../utils.mjs';
import { buildMatchesCsv } from '../matches-csv.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** GET /api/admin/commissions — commissions reellement encaissees. */
export const handleAdminCommissionsRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/admin/commissions') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    try {
      respondJson(res, 200, { ok: true, commissions: getCommissionStats() }, req);
    } catch (err) {
      log.error('Échec de lecture des commissions (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors du calcul des commissions.', code: 'COMMISSIONS_ERROR' }, req);
    }
    return true;
  }
  return false;
};

/** GET /api/admin/finance/debts — dettes actionnables, sans mutation. */
export const handleAdminFinanceDebtsRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/admin/finance/debts') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const typeFilter = (url.searchParams.get('type') || '').trim();
      const { limit, offset } = parseQueryParams(req.url);
      const cap = Math.min(Math.max(limit || 200, 1), 500);
      const { summary, debts } = collectFinanceDebts({
        matches: getStateCollection('matches'),
        tournaments: getStateCollection('tournaments'),
        leagues: getStateCollection('leagues'),
        brLobbies: getStateCollection('brLobbies'),
        listUserIds,
        getWallet: (userId) => getUserById(userId)?.wallet,
        nowMs: Date.now(),
      });
      const filtered = typeFilter
        ? debts.filter((d) => d.type === typeFilter)
        : debts;
      const items = filtered.slice(offset, offset + cap);
      respondJson(res, 200, {
        ok: true,
        summary,
        debts: items,
        total: filtered.length,
        limit: cap,
        offset,
        thresholds: { staleMs: FINANCE_STALE_MS, criticalMs: FINANCE_CRITICAL_MS },
        generatedAt: getNow(),
      }, req);
    } catch (err) {
      log.error('Échec de calcul des dettes (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors du calcul des dettes.', code: 'FINANCE_DEBTS_ERROR' }, req);
    }
    return true;
  }
  return false;
};

/** GET /api/admin/matches/export — export JSON ou CSV de l'historique. */
export const handleAdminMatchesExportRead = async ({ req, res, pathname }) => {
  if (req.method === 'GET' && pathname === '/api/admin/matches/export') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const from = (url.searchParams.get('from') || '').trim() || undefined;
      const to = (url.searchParams.get('to') || '').trim() || undefined;
      const format = (url.searchParams.get('format') || 'csv').toLowerCase();

      const result = await exportMatchHistory({ from, to });

      if (!result.ok) {
        respondJson(res, 503, {
          ok: false,
          error: 'Export indisponible, réessaie dans un instant.',
          code: 'SERVER_BUSY',
        }, req);
        return true;
      }

      if (result.degraded) {
        // Base absente : le CSV serait vide et se lirait comme « aucun match ».
        respondJson(res, 503, {
          ok: false,
          error: 'Aucune base configurée : rien à exporter. Historique indisponible, pas vide.',
          code: 'SERVER_BUSY',
        }, req);
        return true;
      }

      const stamp = getNow().slice(0, 10);
      const filename = `zoyd-matchs-${from || 'debut'}_${to || stamp}.${format === 'json' ? 'json' : 'csv'}`;

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.end(JSON.stringify({
          ok: true,
          exportedAt: getNow(),
          from: from || null,
          to: to || null,
          total: result.total,
          matches: result.matches,
        }, null, 2));
        return true;
      }

      const csv = buildMatchesCsv(result.matches);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.end(csv);
      log.info('Export de l\'historique des matchs (admin)', { adminId: session.user.id, total: result.total, format });
    } catch (err) {
      log.error('Échec de l\'export des matchs (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors de l’export.', code: 'EXPORT_ERROR' }, req);
    }
    return true;
  }
  return false;
};
