/**
 * server/routes/wallet-payment-verification.mjs - Verification d'un depot FedaPay.
 * Le corps est parse hors mutex ; le credit et sa notification restent dans le mutex.
 */
import { getClientIp, rateLimitGuard, getPeerAddress } from '../rate-limiter.mjs';
import {
  getAuthenticatedAppSession,
  parseRequestBody,
  respondJson,
  respondMappedError,
} from '../http-utils.mjs';
import { getServerWallet } from '../wallet-engine.mjs';
import { withWalletMutex } from '../mutex.mjs';
import { verifyFedaPayTransactionAndCredit } from '../payment-engine.mjs';
import { formatZcForNotification } from '../utils.mjs';
import { deliverNotification } from '../push-notifications.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('wallet-routes');

/** POST /api/wallet/verify-fedapay — relit et credite une transaction approuvee. */
export const handleWalletFedaPayVerification = async ({ req, res, pathname, io }) => {
  if (req.method === 'POST' && pathname === '/api/wallet/verify-fedapay') {
    const session = getAuthenticatedAppSession(req);
    if (!session) {
      respondJson(res, 401, { ok: false, error: 'Session joueur requise.', code: 'AUTH_REQUIRED' });
      return true;
    }
    if (!rateLimitGuard(res, getClientIp(req), 'wallet', getPeerAddress(req))) { return true; }

    // Le corps est lu HORS du verrou : le verrou doit couvrir la MUTATION,
    // pas le parsing (meme regle que sur les routes de match).
    //
    // Un client qui envoie ses en-tetes puis n'envoie jamais son corps (1 Mo
    // coupe, ou un client qui traine) retenait le verrou de PORTEFEUILLE
    // pendant toute la lecture : les retraits, les gains de match et les
    // commissions d'arbitre du joueur restaient alors tous en attente sur le
    // meme mutex.
    let body;
    try {
      body = await parseRequestBody(req);
    } catch (error) {
      respondMappedError(res, error);
      return true;
    }

    try { await withWalletMutex(session.user.id, async () => {
      // FedaPay renvoie un id NUMÉRIQUE (ex: 23) : on accepte number et string.
      const transactionId = body.transactionId === undefined || body.transactionId === null
        ? ''
        : String(body.transactionId);
      if (!/^\d{1,20}$/.test(transactionId)) {
        respondJson(res, 400, { ok: false, error: 'transactionId invalide.', code: 'INVALID_TRANSACTION_ID' });
        return true;
      }

      const outcome = await verifyFedaPayTransactionAndCredit(transactionId, session.user);
      const wallet = getServerWallet(session.user.id);

      // Le crédit FedaPay ne montrait qu'un toast éphémère : rien dans le
      // centre de notifications. Un joueur qui recharge puis ferme l'onglet
      // n'avait aucune trace du dépôt, et le reçu n'était consultable qu'en
      // fouillant l'historique du portefeuille.
      // `requireInteraction: false` : un dépôt réussi ne doit pas exiger une
      // action du joueur, tout en restant dans le centre de notifications.
      await deliverNotification(io, session.user.id, {
        title: 'Dépôt crédité',
        body: `${formatZcForNotification(outcome.amountZC)} ajoutés à ton portefeuille via FedaPay.`,
        url: '/wallet',
        tag: `deposit-${transactionId}`,
        type: 'wallet_update',
        requireInteraction: false,
      }).catch((notifyError) => {
        // Une notification ratée ne doit jamais faire échouer le crédit :
        // l'argent est déjà dans le portefeuille à ce stade.
        log.error('Échec de la notification de dépôt', { userId: session.user.id, error: notifyError.message });
      });

      respondJson(res, 200, {
        ok: true,
        amount: outcome.amountZC,
        wallet,
        user: outcome.user
      });
    }); } catch (error) {
      // Préserve les codes métier (ALREADY_PROCESSED → 409, IN_PROGRESS → 409, etc.)
      // au lieu de tout écraser en 400 générique
      log.error('Échec de la vérification du paiement', { message: error.message, code: error.code });
      if (error && typeof error.code === 'string' && error.code !== 'UNKNOWN_ERROR') {
        respondMappedError(res, error);
      } else {
        respondJson(res, 400, { ok: false, error: 'Vérification du paiement échouée.', code: 'PAYMENT_FAILED' });
      }
    }
    return true;
  }
  return false;
};
