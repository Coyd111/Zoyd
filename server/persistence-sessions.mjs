/**
 * server/persistence-sessions.mjs - Sessions REST et realtime, rotation et revocation.
 * Les Maps sont uniques ici. Utilisateurs et sanctions sont resolus par injection,
 * jamais en reimportant la facade persistence.mjs.
 */
import crypto from 'node:crypto';
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { getNow } from './utils.mjs';
import { evictOldest } from './persistence-normalizers.mjs';
import { sbDelete, sbFire, sbUpdate, sbUpsert } from './persistence-supabase.mjs';

const log = createLogger('persistence');
const memoryAuthSessions = new Map();
const MAX_AUTH_SESSIONS = 50000;
const memoryRealtimeSessions = new Map();
const MAX_REALTIME_SESSIONS = 50000;

let getUserById = () => null;
let getBlockingSanction = () => null;

export const configureSessionResolvers = (resolvers) => {
  getUserById = resolvers.getUserById;
  getBlockingSanction = resolvers.getBlockingSanction;
};

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const ROTATION_GRACE_MS = 10 * 60 * 1000;
const SESSION_ROTATION_MS = 30 * 60 * 1000;

const hashSessionToken = (token) =>
  crypto.createHash('sha256').update(String(token || '')).digest('hex');

let sbLineageSupporte = null;
const lineageSupporte = async () => {
  if (sbLineageSupporte !== null) return sbLineageSupporte;
  if (!supabase) { sbLineageSupporte = false; return false; }
  try {
    const { error } = await supabase
      .from('auth_sessions')
      .select('token,absolute_expires_at,supersedes')
      .limit(1);
    sbLineageSupporte = !error;
  } catch {
    sbLineageSupporte = false;
  }
  if (!sbLineageSupporte) {
    log.warn(
      'Colonnes de filiation de session absentes : les sessions resteront en mémoire seule',
      { attendu: 'ALTER TABLE auth_sessions ADD COLUMN absolute_expires_at, supersedes' }
    );
  }
  return sbLineageSupporte;
};

export const hydrateSessionCollections = ({ authSessions, rtSessions }) => {
  for (const s of authSessions) {
    if (!s.token || !s.user_id) continue;
    if (s.expires_at && new Date(s.expires_at) <= new Date()) continue;
    memoryAuthSessions.set(s.token, {
      tokenHash: s.token,
      userId: s.user_id,
      issuedAt: s.issued_at,
      expiresAt: s.expires_at,
      absoluteExpiresAt: s.absolute_expires_at
        || new Date(Date.parse(s.issued_at || 0) + SESSION_ABSOLUTE_LIFETIME_MS).toISOString(),
      supersedes: s.supersedes || null,
    });
  }

  for (const s of rtSessions) {
    if (!s.token || !s.user_id) continue;
    if (s.expires_at && new Date(s.expires_at) <= new Date()) continue;
    memoryRealtimeSessions.set(s.token, { tokenHash: s.token, userId: s.user_id, pseudo: s.pseudo, role: s.role, issuedAt: s.issued_at, expiresAt: s.expires_at });
  }
};

export const clearSessionCollections = () => {
  memoryAuthSessions.clear();
  memoryRealtimeSessions.clear();
};

const createTokenRecord = async (type, userId, extra = {}, absoluteDeadline = null) => {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(token);
  const issuedAt = getNow();
  const ttl = type === 'auth' ? SESSION_TTL_MS : 6 * 60 * 60 * 1000;
  const sliding = Date.now() + ttl;
  const expiresAt = new Date(
    absoluteDeadline ? Math.min(sliding, Date.parse(absoluteDeadline)) : sliding
  ).toISOString();
  // Le token en clair ne vit que dans la reponse ; seule son empreinte est stockee.
  const record = { tokenHash, userId, issuedAt, expiresAt, ...extra };

  if (type === 'auth') {
    // La borne absolue est calculee une fois puis heritee par chaque rotation.
    const absoluteExpiresAt = Date.parse(absoluteDeadline ?? '') || (Date.now() + SESSION_ABSOLUTE_LIFETIME_MS);
    record.absoluteExpiresAt = new Date(absoluteExpiresAt).toISOString();
    evictOldest(memoryAuthSessions, MAX_AUTH_SESSIONS);
    memoryAuthSessions.set(tokenHash, record);
    const ligne = { token: tokenHash, user_id: userId, issued_at: issuedAt, expires_at: expiresAt };
    if (await lineageSupporte()) ligne.absolute_expires_at = record.absoluteExpiresAt;
    await sbUpsert('auth_sessions', ligne);
  } else {
    evictOldest(memoryRealtimeSessions, MAX_REALTIME_SESSIONS);
    memoryRealtimeSessions.set(tokenHash, record);
    await sbUpsert('realtime_sessions', { token: tokenHash, user_id: userId, pseudo: extra.pseudo, role: extra.role, issued_at: issuedAt, expires_at: expiresAt });
  }

  const { tokenHash: _internalHash, ...publicFields } = record;
  return { ...publicFields, token };
};

const cleanupExpired = (map) => {
  const now = Date.now();
  for (const [tokenHash, session] of map) {
    if (!session.expiresAt) continue;
    if (new Date(session.expiresAt).getTime() <= now) map.delete(tokenHash);
    // Session supplantee : grace le temps de recevoir le cookie successeur.
    else if (session.supersededAt && Date.now() - session.supersededAt > ROTATION_GRACE_MS) {
      delete session.pendingToken;
      map.delete(tokenHash);
    }
  }
};

export const cleanupExpiredSessions = () => {
  cleanupExpired(memoryAuthSessions);
  cleanupExpired(memoryRealtimeSessions);
};

export const createAuthSession = async (userId) => {
  const session = await createTokenRecord('auth', userId);
  return { ...session, user: getUserById(userId) };
};

export const getAuthSession = (token, opts = {}) => {
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const session = memoryAuthSessions.get(tokenHash);
  if (!session) return null;
  if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
    memoryAuthSessions.delete(tokenHash);
    return null;
  }
  const user = getUserById(session.userId);
  if (!user) { memoryAuthSessions.delete(tokenHash); return null; }

  // Sanction bloquante : la session est detruite, pas seulement refusee.
  if (getBlockingSanction(session.userId)) {
    memoryAuthSessions.delete(tokenHash);
    return null;
  }

  // Rotation apres 30 min, avec fenetre de grace pour le cookie precedent.
  if (!opts.skipRotation) {
    if (session.pendingToken) {
      if (typeof opts.emitToken === 'function') opts.emitToken(session.pendingToken);
    } else if (!session.rotationEmittedAt) {
      const sessionAge = Date.now() - new Date(session.issuedAt).getTime();
      if (sessionAge > SESSION_ROTATION_MS) {
        // Anti-tempete : deux requetes paralleles ne doivent pas ecraser le cookie.
        session.rotationEmittedAt = Date.now();
        rotateAuthSession(session, user)
          .then((newToken) => { if (newToken && typeof opts.emitToken === 'function') opts.emitToken(newToken); })
          .catch(err => { delete session.rotationEmittedAt; log.error('Échec de la rotation de session', err); });
      }
    }
  }

  const { pendingToken: _pending, ...safeSession } = session;
  return { ...safeSession, user };
};

const rotateAuthSession = async (session, user) => {
  // La borne absolue est heritee de la mere, jamais recalculee depuis expiresAt.
  const newSession = await createTokenRecord('auth', session.userId, {}, session.absoluteExpiresAt);
  const newHash = hashSessionToken(newSession.token);
  const newEntry = memoryAuthSessions.get(newHash);

  // Une rotation en vol ne doit jamais ressusciter une session revoquee.
  if (!memoryAuthSessions.has(session.tokenHash)) {
    memoryAuthSessions.delete(newHash);
    sbFire('deleteAuthSession', () => sbDelete('auth_sessions', { token: newHash }));
    log.info('Rotation de session abandonnee : session revoquee entre-temps');
    return null;
  }

  if (newEntry) {
    newEntry.user = user;
    newEntry.supersedes = session.tokenHash;
    if (await lineageSupporte()) {
      sbFire('persistSessionLineage', () =>
        sbUpdate('auth_sessions', { token: newHash }, { supersedes: session.tokenHash })
      );
    }
    // La session mere herite du marquage 2FA valide.
    if (session.admin2faVerified && session.admin2faExpires > Date.now()) {
      newEntry.admin2faVerified = true;
      newEntry.admin2faExpires = session.admin2faExpires;
    }
  }
  session.supersededAt = Date.now();
  session.supersededBy = newHash;
  // Le successeur en clair ne vit qu'en RAM, pendant la grace de livraison.
  session.pendingToken = newSession.token;
  return newSession.token;
};

export const deleteAuthSession = (token) => {
  if (!token) return;
  const tokenHash = hashSessionToken(token);
  // Remonter la filiation : presenter un jeton fils supprime aussi ses meres.
  const hashes = new Set([tokenHash]);
  {
    let cursor = memoryAuthSessions.get(tokenHash);
    const garde = new Set([tokenHash]);
    while (cursor?.supersedes && !garde.has(cursor.supersedes)) {
      hashes.add(cursor.supersedes);
      garde.add(cursor.supersedes);
      cursor = memoryAuthSessions.get(cursor.supersedes);
    }
    const present = memoryAuthSessions.get(tokenHash);
    if (present?.supersededBy) hashes.add(present.supersededBy);
  }
  for (const h of hashes) {
    memoryAuthSessions.delete(h);
    sbFire('deleteAuthSession', () => sbDelete('auth_sessions', { token: h }));
  }
};

export const markAdmin2faVerified = (token) => {
  if (!token) return false;
  const stored = memoryAuthSessions.get(hashSessionToken(token));
  if (!stored) return false;
  const expires = Date.now() + 5 * 60 * 1000;
  stored.admin2faVerified = true;
  stored.admin2faExpires = expires;
  let successor = stored.supersededBy ? memoryAuthSessions.get(stored.supersededBy) : null;
  if (successor) {
    successor.admin2faVerified = true;
    successor.admin2faExpires = expires;
  }
  return true;
};

export const revokeAuthSessionsForUser = (userId) => {
  if (!userId) return;
  const hashes = [];
  for (const [tokenHash, record] of memoryAuthSessions) {
    if (record?.userId === userId) hashes.push(tokenHash);
  }
  for (const tokenHash of hashes) {
    // Un successeur en clair ne doit pas survivre a la revocation.
    delete memoryAuthSessions.get(tokenHash)?.pendingToken;
    memoryAuthSessions.delete(tokenHash);
  }
  sbFire('revokeAuthSessionsForUser', () => sbDelete('auth_sessions', { user_id: userId }));
};

export const createRealtimeSession = async ({ userId, pseudo, role }) => {
  return await createTokenRecord('realtime', userId, { pseudo, role });
};

export const getRealtimeSession = (token) => {
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const s = memoryRealtimeSessions.get(tokenHash);
  if (!s) return null;
  if (s.expiresAt && new Date(s.expiresAt) < new Date()) {
    memoryRealtimeSessions.delete(tokenHash);
    return null;
  }
  if (getBlockingSanction(s.userId)) {
    memoryRealtimeSessions.delete(tokenHash);
    return null;
  }
  // Le role est RELU : une retrogradation ne doit pas survivre six heures.
  const user = getUserById(s.userId);
  if (!user) {
    memoryRealtimeSessions.delete(tokenHash);
    return null;
  }
  return { ...s, role: user.role };
};

export const getOrCreateRealtimeSessionForUser = async (userId) => {
  const now = new Date();
  for (const s of memoryRealtimeSessions.values()) {
    if (s.userId === userId && s.expiresAt && new Date(s.expiresAt) > now) {
      const { tokenHash: _hash, ...safe } = s;
      return safe;
    }
  }
  const user = getUserById(userId);
  return await createRealtimeSession({ userId, pseudo: user?.pseudo || 'Joueur', role: user?.role || 'player' });
};

export const deleteRealtimeSession = (token) => {
  if (!token) return;
  const tokenHash = hashSessionToken(token);
  memoryRealtimeSessions.delete(tokenHash);
  sbFire('deleteRealtimeSession', () => sbDelete('realtime_sessions', { token: tokenHash }));
};

export const deleteRealtimeSessionsForUser = (userId) => {
  const hashes = [];
  for (const [tokenHash, session] of memoryRealtimeSessions) {
    if (session.userId === userId) hashes.push(tokenHash);
  }
  for (const tokenHash of hashes) {
    memoryRealtimeSessions.delete(tokenHash);
  }
  sbFire('deleteRealtimeSessionsForUser', () => sbDelete('realtime_sessions', { user_id: userId }));
};
