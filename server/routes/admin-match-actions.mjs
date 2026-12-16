/**
 * server/routes/admin-match-actions.mjs - Attribution, litige et annulation admin.
 * Chaque machine a etat est deplacee entierement, sans changer ses phases.
 */
import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { respondJson, parseRequestBody, respondMappedError } from '../http-utils.mjs';
import { getStateCollection, sanitizeText } from '../persistence.mjs';
import {
  submitMatchResultOnServer,
  settlePendingMatchResult,
  resolveDisputeOnServer,
  cancelMatchOnServer,
} from '../match-engine.mjs';
import { saveMatches, buildMatchActionPayload } from '../state-helpers.mjs';
import { withMatchMutex } from '../mutex.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** POST /api/admin/matches/:id/award — resultat persiste, puis settlement. */
export const handleAdminMatchAward = async ({ req, res, pathname, io }) => {
  const adminMatchAward = pathname.match(/^\/api\/admin\/matches\/([^/]+)\/award$/);
  if (req.method === 'POST' && adminMatchAward) {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;

    // Parsing hors lock : le mutex global ne doit couvrir que la mutation.
    let body;
    try {
      body = await parseRequestBody(req);
    } catch (error) {
      respondMappedError(res, error);
      return true;
    }
    try { await withMatchMutex(async () => {
      if (body.winnerTeam !== 0 && body.winnerTeam !== 1) {
        respondJson(res, 400, { ok: false, error: 'winnerTeam doit être 0 ou 1.', code: 'INVALID_WINNER' });
        return;
      }
      const currentMatches = getStateCollection('matches');
      const targetMatch = currentMatches.find((entry) => entry.id === adminMatchAward[1]);
      const defaultScores = body.winnerTeam === 0 ? { team0: 1, team1: 0 } : { team0: 0, team1: 1 };
      // Décision de modération = décision finale : pas de fenêtre de
      // confirmation (l'admin arbitre, les joueurs n'ont plus à confirmer).
      //
      // MAIS en DEUX PHASES, comme le chemin joueur. `deferSettlement: true`
      // persiste d'abord `payoutDistributed: 'pending'`, et le versement a
      // lieu ensuite. Avec `false`, les portefeuilles étaient crédités AVANT
      // `saveMatches` : un crash ou un 503 d'écriture Supabase entre les deux
      // laissait l'argent parti sans trace, et l'admin pouvait attribuer une
      // seconde fois. Le job de reprise du cron doit pouvoir voir le match.
      const outcome = await submitMatchResultOnServer(currentMatches, session.user, adminMatchAward[1], {
        winnerTeam: body.winnerTeam,
        scores: targetMatch?.result?.scores || defaultScores,
        screenshots: targetMatch?.result?.screenshots || [],
        proofs: targetMatch?.result?.proofs,
        arbiterNotes: body.arbiterNotes || 'Resolution admin depuis le command center.',
        submittedBy: 'admin-dashboard',
      }, { deferSettlement: true });

      // Phase 1 : le résultat est persisté avec `payoutDistributed:'pending'`.
      await saveMatches(io, outcome.matches, outcome.match);

      // Phase 2 : le versement, maintenant que l'état est en base.
      const settled = await settlePendingMatchResult(outcome.matches, adminMatchAward[1]);
      await saveMatches(io, settled.matches, settled.match);

      if (settled.match?.result?.payoutDistributed !== true) {
        log.error('Attribution du règlement incomplète (admin)', { matchId: adminMatchAward[1] });
      }
      log.info('Action admin : attribution du match', { adminId: session.user.id, adminPseudo: session.user.pseudo, matchId: adminMatchAward[1], winnerTeam: body.winnerTeam });
      // Le payload doit porter le match SETTLE (phase 2), pas l'issue de la
      // phase 1 : `payoutDistributed` y vaut `true` seulement apres le
      // versement reel. Renvoyer `outcome.match` afficherait `pending` a
      // l'admin alors que l'argent est distribue.
      respondJson(res, 200, buildMatchActionPayload(settled.match, session.user.id));
    });
    } catch (error) {
      respondMappedError(res, error);
    }
    return true;
  }
  return false;
};

/** POST /api/admin/matches/:id/resolve-dispute — action explicite settle/refund. */
export const handleAdminMatchResolveDispute = async ({ req, res, pathname, io }) => {
  const adminMatchResolve = pathname.match(/^\/api\/admin\/matches\/([^/]+)\/resolve-dispute$/);
  if (req.method === 'POST' && adminMatchResolve) {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;

    // Parsing hors lock : le mutex global ne doit couvrir que la mutation.
    let body;
    try {
      body = await parseRequestBody(req);
    } catch (error) {
      respondMappedError(res, error);
      return true;
    }
    try { await withMatchMutex(async () => {
      // `action` explicite : le règlement d'un litige BOUGGE de l'argent
      // (paiement du résultat ou remboursement des passes). Sans cela, un
      // litige clos laissait la cagnotte gelée pour toujours.
      const outcome = await resolveDisputeOnServer(
        getStateCollection('matches'),
        session.user,
        adminMatchResolve[1],
        // La note vit dans l'etat du match et revient au joueur :
        // le texte lit comme le reste de la base (sanitizeText).
        sanitizeText(body.resolution || '') || 'Litige clos par moderation.',
        { action: body.action }
      );
      await saveMatches(io, outcome.matches, outcome.match);
      log.info('Action admin : traitement du litige', { adminId: session.user.id, adminPseudo: session.user.pseudo, matchId: adminMatchResolve[1], resolution: body.resolution });
      respondJson(res, 200, buildMatchActionPayload(outcome.match, session.user.id));
    });
    } catch (error) {
      respondMappedError(res, error);
    }
    return true;
  }
  return false;
};

/** POST /api/admin/matches/:id/cancel — annulation et remboursement par le moteur. */
export const handleAdminMatchCancel = async ({ req, res, pathname, io }) => {
  const adminMatchCancel = pathname.match(/^\/api\/admin\/matches\/([^/]+)\/cancel$/);
  if (req.method === 'POST' && adminMatchCancel) {
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;

    // Parsing hors lock : le mutex global ne doit couvrir que la mutation.
    let body;
    try {
      body = await parseRequestBody(req);
    } catch (error) {
      respondMappedError(res, error);
      return true;
    }
    try { await withMatchMutex(async () => {
      const outcome = await cancelMatchOnServer(
        getStateCollection('matches'),
        session.user,
        adminMatchCancel[1],
        // Meme classe que la resolution de litige : la raison est stockee
        // et re-exposee au joueur, elle passe par sanitizeText.
        sanitizeText(body.reason || '') || 'Match annule par moderation.'
      );
      await saveMatches(io, outcome.matches, outcome.match);
      log.info('Action admin : annulation du match', { adminId: session.user.id, adminPseudo: session.user.pseudo, matchId: adminMatchCancel[1], reason: body.reason });
      respondJson(res, 200, buildMatchActionPayload(outcome.match, session.user.id));
    });
    } catch (error) {
      respondMappedError(res, error);
    }
    return true;
  }
  return false;
};
