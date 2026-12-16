/**
 * server/persistence-moderation.mjs - Sanctions et signalements.
 * Aucun import de la facade : les regles metier restent dans moderation.mjs,
 * les appels Supabase dans persistence-supabase.mjs.
 */
import crypto from 'node:crypto';
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { getNow } from './utils.mjs';
import { computeExpiry, isSanctionActive, severityForReason } from './moderation.mjs';
import { sbSelect, sbUpsert } from './persistence-supabase.mjs';

const log = createLogger('persistence');

export const listUserReports = async ({ status, targetId, limit = 50, offset = 0 } = {}) => {
  // Mode memoire : l'absence de table est explicite, jamais un succes vide.
  if (!supabase) return { ok: true, reports: [], total: 0, degraded: true };

  let q = supabase.from('user_reports').select(
    'id, payload, created_at, status, severity, resolution, sanction_id, reviewed_by, reviewed_at',
    { count: 'exact' }
  );
  if (status) q = q.eq('status', status);
  if (targetId) q = q.eq('target_id', targetId);
  const { data, error, count } = await q
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    log.error('Erreur de lecture de user_reports', { message: error.message, code: error.code });
    return { ok: false, reports: [], total: 0 };
  }

  const reports = (data || []).map((row) => {
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    return {
      id: row.id,
      reporterId: payload.reporterId ?? row.reporter_id ?? null,
      reporterPseudo: payload.reporterPseudo ?? '',
      targetId: payload.targetId ?? row.target_id ?? null,
      reason: payload.reason ?? row.reason ?? 'other',
      description: payload.description ?? '',
      severity: row.severity || severityForReason(payload.reason ?? row.reason ?? 'other'),
      status: row.status || payload.status || 'pending',
      resolution: row.resolution || null,
      sanctionId: row.sanction_id || null,
      reviewedBy: row.reviewed_by || null,
      reviewedAt: row.reviewed_at || null,
      createdAt: row.created_at || payload.createdAt || null,
    };
  });

  return { ok: true, reports, total: typeof count === 'number' ? count : reports.length };
};

// Map en memoire par joueur, rechargee au demarrage : l application est
// immediate, sans requete en base a chaque appel authentifie.
const memorySanctions = new Map();
const MAX_SANCTIONS = 200000;
let sanctionsPersisted = null;

export const getSanctionsPersisted = () => sanctionsPersisted;

const normalizeSanctionRow = (row) => ({
  id: row.id,
  userId: row.user_id,
  kind: row.kind,
  reason: row.reason || '',
  note: row.note || '',
  reportId: row.report_id || null,
  issuedBy: row.issued_by,
  issuedAt: row.issued_at,
  expiresAt: row.expires_at || null,
  revokedAt: row.revoked_at || null,
  revokedBy: row.revoked_by || null,
});

export const loadSanctions = async () => {
  memorySanctions.clear();
  if (!supabase) {
    sanctionsPersisted = false;
    return false;
  }
  try {
    const rows = await sbSelect('user_sanctions');
    if (!rows) {
      sanctionsPersisted = false;
      return false;
    }
    for (const row of rows) {
      const sanction = normalizeSanctionRow(row);
      if (!memorySanctions.has(sanction.userId)) memorySanctions.set(sanction.userId, []);
      memorySanctions.get(sanction.userId).push(sanction);
    }
    sanctionsPersisted = true;
    return true;
  } catch (err) {
    log.warn('user_sanctions indisponible', { message: err?.message });
    sanctionsPersisted = false;
    return false;
  }
};

export const getActiveSanctions = (userId) => {
  const list = memorySanctions.get(userId);
  if (!list) return [];
  return list.filter((s) => isSanctionActive(s));
};

export const getBlockingSanction = (userId) => {
  const active = getActiveSanctions(userId);
  // Un definitif prime sur un temporaire : c'est la sanction la plus forte.
  return (
    active.find((s) => s.kind === 'permanent_ban') ||
    active.find((s) => s.kind === 'temporary_ban') ||
    null
  );
};

export const listSanctionsForUser = (userId) =>
  [...(memorySanctions.get(userId) || [])].sort((a, b) =>
    new Date(b.issuedAt).getTime() - new Date(a.issuedAt).getTime()
  );

export const createSanction = async ({
  userId,
  kind,
  reason = '',
  note = '',
  reportId = null,
  issuedBy,
  durationDays,
}) => {
  if (!userId || !kind || !issuedBy) return { ok: false };

  const sanction = {
    id: `SN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    userId,
    kind,
    reason,
    note,
    reportId,
    issuedBy,
    issuedAt: getNow(),
    expiresAt: computeExpiry(kind, durationDays),
    revokedAt: null,
    revokedBy: null,
  };

  if (!memorySanctions.has(userId)) memorySanctions.set(userId, []);
  const list = memorySanctions.get(userId);
  list.push(sanction);
  if (list.length > MAX_SANCTIONS) list.splice(0, list.length - MAX_SANCTIONS);

  const written = await sbUpsert('user_sanctions', {
    id: sanction.id,
    user_id: sanction.userId,
    kind: sanction.kind,
    reason: sanction.reason,
    note: sanction.note,
    report_id: sanction.reportId,
    issued_by: sanction.issuedBy,
    issued_at: sanction.issuedAt,
    expires_at: sanction.expiresAt,
    revoked_at: null,
    revoked_by: null,
  });

  if (written === false) {
    list.pop();
    return { ok: false };
  }
  return { ok: true, sanction };
};

export const listActiveSanctions = ({ userId, limit = 200 } = {}) => {
  const out = [];
  for (const [id, list] of memorySanctions) {
    if (userId && id !== userId) continue;
    for (const sanction of list) {
      if (isSanctionActive(sanction)) out.push(sanction);
    }
  }
  return out
    .sort((a, b) => new Date(b.issuedAt).getTime() - new Date(a.issuedAt).getTime())
    .slice(0, Math.max(1, Math.min(limit, 500)));
};

export const revokeSanction = async (sanctionId, revokedBy) => {
  let target = null;
  for (const list of memorySanctions.values()) {
    const found = list.find((s) => s.id === sanctionId);
    if (found) { target = found; break; }
  }
  if (!target || target.revokedAt) return false;

  target.revokedAt = getNow();
  target.revokedBy = revokedBy;

  const written = await sbUpsert('user_sanctions', {
    id: target.id,
    user_id: target.userId,
    kind: target.kind,
    reason: target.reason,
    note: target.note,
    report_id: target.reportId,
    issued_by: target.issuedBy,
    issued_at: target.issuedAt,
    expires_at: target.expiresAt,
    revoked_at: target.revokedAt,
    revoked_by: target.revokedBy,
  });

  if (written === false) {
    target.revokedAt = null;
    target.revokedBy = null;
    return false;
  }
  return true;
};

export const resolveReport = async ({ reportId, resolution, adminId, note = '', durationDays }) => {
  if (!reportId || !resolution || !adminId) return { ok: false, code: 'INVALID_INPUT' };

  const rows = await sbSelect('user_reports', { id: reportId });
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { ok: false, code: 'REPORT_NOT_FOUND' };
  if (row.status && row.status !== 'pending') {
    // Rejouer creerait une seconde sanction pour le meme fait.
    return { ok: false, code: 'ALREADY_REVIEWED' };
  }

  const finalStatus = resolution === 'dismissed' ? 'resolved' : 'resolved';
  let sanction = null;

  if (resolution !== 'dismissed') {
    const created = await createSanction({
      userId: row.target_id || (row.payload && row.payload.targetId),
      kind: resolution,
      reason: (row.payload && row.payload.reason) || row.reason || '',
      note,
      reportId,
      issuedBy: adminId,
      durationDays,
    });
    if (!created.ok) return { ok: false, code: 'SANCTION_FAILED' };
    sanction = created.sanction;
  }

  const written = await sbUpsert('user_reports', {
    id: reportId,
    reporter_id: row.reporter_id || null,
    target_id: row.target_id || null,
    reason: row.reason || null,
    status: finalStatus,
    severity: row.severity || null,
    resolution,
    sanction_id: sanction ? sanction.id : null,
    reviewed_by: adminId,
    reviewed_at: getNow(),
    payload: row.payload || null,
    created_at: row.created_at,
  });

  if (written === false) {
    return { ok: false, code: 'UPDATE_FAILED', sanction };
  }
  return { ok: true, sanction };
};
