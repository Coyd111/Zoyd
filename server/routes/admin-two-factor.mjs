/**
 * server/routes/admin-two-factor.mjs - Configuration et verification TOTP admin.
 *
 * Le trio status / setup / enable / verify est le SEUL ensemble admin qui
 * utilise `requireAdmin` au lieu de `requireAdmin2fa` : c'est lui qui ouvre
 * la fenetre 2FA.
 *
 * PIEGE : l'installation de la 2FA exige le mot de passe admin : le garde
 *   anti-takeover repose sur un secret en base, pas seulement en memoire.
 * PIEGE : re-enroller une 2FA ACTIVE est refuse (409 `2FA_ALREADY_ENABLED`).
 * PIEGE : `markAdmin2faVerified` agit sur la session STOCKEE : muter la
 *   copie renvoyee par `getAuthSession` n'a aucun effet.
 * PIEGE : la fenetre TOTP est de 30 s : l'interface doit afficher le temps
 *   restant.
 *
 * `readPersistedAdmin2fa` est INJECTE par `admin.mjs` : sa source de verite
 * persiste reste dans la facade, cette extraction ne la modifie pas.
 */
import crypto from 'node:crypto';

import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import {
  verifyTotp,
  toBase32,
  adminTotpSecrets,
  requireAdmin,
  TOTP_PERIOD,
} from '../admin-totp.mjs';
import {
  respondJson,
  parseRequestBody,
  readSessionToken,
} from '../http-utils.mjs';
import {
  saveAdminTotpSecret,
  markAdmin2faVerified,
  getMfaLockState,
  recordMfaFailure,
  clearMfaFailures,
  verifyUserPassword,
} from '../persistence.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** Routes `/api/admin/2fa/*`, dans l'ordre historique status/setup/enable/verify. */
export const handleAdminTwoFactorRoutes = async ({ req, res, pathname, readPersistedAdmin2fa }) => {
  // SEC-R4: Admin 2FA status — whether TOTP is enabled for this admin
  if (req.method === 'GET' && pathname === '/api/admin/2fa/status') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin(req, res);
    if (!session) return true;
    const entry = adminTotpSecrets.get(session.user.id);
    respondJson(res, 200, { ok: true, enabled: !!entry?.enabled, serverTime: Date.now(), period: TOTP_PERIOD });
    return true;
  }

  // SEC-R4: Admin 2FA setup — generate TOTP secret for admin
if (req.method === 'POST' && pathname === '/api/admin/2fa/setup') {
      if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
      const session = requireAdmin(req, res);
      if (!session) return true;

      // Mot de passe OBLIGATOIRE.
      //
      // Avant, cette route n'exigeait qu'une session. Son garde anti-takeover
      // reposait sur `adminTotpSecrets`, un Map EN MEMOIRE : si la ligne
      // `admin_2fa_secrets` manquait — echec d'ecriture non bloquant, table
      // absente, le Map est vide au demarrage — le garde voyait `undefined`,
      // renvoyait un nouveau secret, et un attaquant disposant du seul mot de
      // passe admin s'auto-enrolait un code valide. Acces financier complet.
      //
      // L'exigence est la MEME que pour un changement d'email, qui demande
      // deja le mot de passe actuel : une asymétrie de protection sur deux
      // operations de la meme gravite n'a pas de sens.
      const setupBody = await parseRequestBody(req).catch(() => ({}));
      if (
        typeof setupBody.currentPassword !== 'string'
        || !setupBody.currentPassword
        || !(await verifyUserPassword(session.user.id, setupBody.currentPassword))
      ) {
        respondJson(res, 403, {
          ok: false,
          error: 'Mot de passe admin incorrect.',
          code: 'INVALID_PASSWORD',
        }, req);
        return true;
      }

      // Anti-takeover : ré-enrôler une 2FA déjà ACTIVE imposerait de connaitre
      // le secret courant. Sans ce garde, un attaquant ayant le seul mot de passe
      // admin remplaçait le secret, s'auto-validait un code et obtenait l'accès
      // financier complet.
      const existing = adminTotpSecrets.get(session.user.id);
    if (existing?.enabled) {
      respondJson(res, 409, {
        ok: false,
        error: '2FA déjà activée. Vérifie un code TOTP pour la re-enroller.',
        code: '2FA_ALREADY_ENABLED',
      });
      return true;
    }

      // Anti-takeover, version PERSISTEE — le garde qui ne peut pas mentir.
      //
      // La Map memoire (`existing`) n'a pas valeur de preuve : elle est vide
      // quand le chargement a echoue (table absente, requete en echec,
      // `ZOYD_2FA_ENC_KEY` absente/erronee — voir `readPersistedAdmin2fa`).
      // Dans ce cas `existing` vaut `undefined`, le garde ci-dessus ne se
      // declenche pas, et le serveur renvoyait un secret NEUF EN CLAIR : un
      // attaquant ayant le seul mot de passe admin s'auto-enrolait et
      // prenait le controle financier complet.
      //
      // La LIGNE PERSISTEE dit la verite : si ce compte a une 2FA active en
      // base, on refuse le re-enrolement, que la Map memoire le sache ou non.
      const persisted = await readPersistedAdmin2fa(session.user.id);
      if (persisted.status === 'unavailable') {
        // Etat 2FA ILLISIBLE : on ne peut pas prouver que ce compte n'a pas
        // deja une 2FA active. Re-enroller serait laisser un mot de passe
        // vole remplacer un secret existant. On refuse — fail-closed.
        log.error('2FA setup refusé : état 2FA admin illisible', {
          adminId: session.user.id,
          error: persisted.error,
        });
        respondJson(res, 503, {
          ok: false,
          error: 'Configuration 2FA indisponible : réessaie dans un instant.',
          code: '2FA_STORE_UNAVAILABLE',
        }, req);
        return true;
      }
      if (persisted.status === 'present' && persisted.enabled) {
        respondJson(res, 409, {
          ok: false,
          error: '2FA déjà activée. Vérifie un code TOTP pour la re-enroller.',
          code: '2FA_ALREADY_ENABLED',
        }, req);
        return true;
      }
    const secret = toBase32(crypto.randomBytes(20));
    adminTotpSecrets.set(session.user.id, { secret, enabled: false, verifiedAt: null });
    try {
      await saveAdminTotpSecret(session.user.id, secret, false);
    } catch (dbErr) {
      log.error('Enrollement 2FA : échec de la sauvegarde du secret', { adminId: session.user.id, error: dbErr.message });
    }
    const otpauthUrl = `otpauth://totp/ZOYD:${encodeURIComponent(session.user.email || session.user.pseudo)}?secret=${secret}&issuer=ZOYD`;
    log.info('Enrollement 2FA lance (admin)', { adminId: session.user.id });
    respondJson(res, 200, { ok: true, otpauthUrl });
    return true;
  }

  // SEC-R4: Admin 2FA enable — verify code and activate 2FA
  if (req.method === 'POST' && pathname === '/api/admin/2fa/enable') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin(req, res);
    if (!session) return true;
    const body = await parseRequestBody(req).catch(() => ({}));
    const { code } = body || {};
    if (!code || typeof code !== 'string') {
      respondJson(res, 400, { ok: false, error: 'Code 2FA requis.', code: 'MFA_REQUIRED' });
      return true;
    }
    const totpEntry = adminTotpSecrets.get(session.user.id);
    if (!totpEntry || !totpEntry.secret) {
      respondJson(res, 400, { ok: false, error: 'Aucune configuration 2FA en cours. Effectuez /api/admin/2fa/setup d\'abord.' });
      return true;
    }
    if (totpEntry.enabled) {
      respondJson(res, 400, { ok: false, error: '2FA déjà activée.', code: 'MFA_ALREADY_ACTIVE' });
      return true;
    }
    if (!verifyTotp(totpEntry.secret, code)) {
      log.warn('Activation 2FA impossible (admin) : code invalide', { adminId: session.user.id });
      respondJson(res, 400, { ok: false, error: 'Code 2FA invalide.', code: 'MFA_INVALID' });
      return true;
    }
    totpEntry.enabled = true;
    totpEntry.verifiedAt = new Date().toISOString();
    adminTotpSecrets.set(session.user.id, totpEntry);
    try {
      await saveAdminTotpSecret(session.user.id, totpEntry.secret, true);
    } catch (dbErr) {
      log.error('Activation 2FA : échec de la sauvegarde du secret', { adminId: session.user.id, error: dbErr.message });
    }
    // Persiste sur la session STOCKÉE (getAuthSession renvoie une copie — muter `session` ne suffit pas)
    //
    // `readSessionToken` et non `readBearerToken` : c'est le token que le
    // GARDE a authentifie (en-tete `Authorization` d'abord). `readBearerToken`
    // privilegierait le COOKIE : quand la requete porte les deux, le
    // marquage 2FA partirait sur une session DIFFERENTE de celle
    // authentifiee — et une session volee se verrait attribuer
    // `admin2faVerified = true` pendant cinq minutes, avec le droit de
    // deplacer l'argent.
    markAdmin2faVerified(readSessionToken(req));
    log.info('2FA activée (admin)', { adminId: session.user.id });
    respondJson(res, 200, { ok: true });
    return true;
  }

  // SEC-R4: Admin 2FA verify — verify TOTP code for financial operations
  if (req.method === 'POST' && pathname === '/api/admin/2fa/verify') {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin(req, res);
    if (!session) return true;
    // Verrouillage PAR COMPTE ADMIN (audit sécurité) : le rate-limit par IP
    // ne suffit pas — un attaquant distribuerait ses essais sur des IPs.
    // 5 échecs → 5 min, persisté dans login_attempts (clé 2fa:<id>).
    const lockKey = session.user.id;
    const lock = await getMfaLockState(lockKey);
    if (lock.lockedUntil && Date.now() < lock.lockedUntil) {
      respondJson(res, 429, { ok: false, error: 'Trop d\'essais 2FA. Réessayez dans 5 minutes.', code: 'ACCOUNT_LOCKED' });
      return true;
    }
    const body = await parseRequestBody(req).catch(() => ({}));
    const { code } = body || {};
    if (!code || typeof code !== 'string') {
      respondJson(res, 400, { ok: false, error: 'Code 2FA requis.', code: 'MFA_REQUIRED' });
      return true;
    }
    const totpEntry = adminTotpSecrets.get(session.user.id);
    if (!totpEntry?.enabled) {
      respondJson(res, 400, { ok: false, error: '2FA non activée pour ce compte admin.', code: 'MFA_NOT_ACTIVE' });
      return true;
    }
    if (!verifyTotp(totpEntry.secret, code)) {
      const next = await recordMfaFailure(lockKey);
      log.warn('Vérification 2FA impossible (admin) : code invalide', { adminId: session.user.id, failures: next.count, locked: Boolean(next.lockedUntil) });
      respondJson(res, 400, { ok: false, error: 'Code 2FA invalide.', code: 'MFA_INVALID' });
      return true;
    }
    clearMfaFailures(lockKey);
    // Persiste sur la session STOCKÉE (getAuthSession renvoie une copie — muter `session` ne suffit pas)
    //
    // Meme token que celui du garde (`readSessionToken`, en-tete
    // `Authorization` d'abord) : marquer une AUTRE session que celle
    // authentifiee laisserait une session volee avec la fenetre 2FA ouverte.
    markAdmin2faVerified(readSessionToken(req));
    log.info('2FA vérifiée (admin)', { adminId: session.user.id });
    respondJson(res, 200, { ok: true });
    return true;
  }

  return false;
};
