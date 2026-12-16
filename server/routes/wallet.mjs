/**
 * server/routes/wallet.mjs - Facade du domaine PORTEFEUILLE.
 *
 * Renvoie `true` des qu'un handler a ecrit la reponse, `false` sinon.
 *
 * Les invariants du retrait (idempotence obligatoire, etat lu DANS le mutex,
 * debit sous verrou / appel FedaPay HORS verrou, remboursement conditionnel,
 * montants autoritaires du moteur) sont documentes et appliques dans
 * `wallet-withdrawals.mjs`.
 *
 * PIEGE : la route de depot est reservee a l'admin AVEC 2FA
 *   (`requireAdmin2fa`) : le garde repond lui-meme, la route ne doit pas
 *   repondre une seconde fois.
 * PIEGE : la notification de depot est best-effort : l'argent est deja
 *   credite, son echec ne doit pas faire echouer la requete.
 */
import { handleWalletHistoryRead, handleWalletMeRead } from './wallet-reads.mjs';
import { handleWalletDeposit } from './wallet-admin-actions.mjs';
import { handleWalletWithdraw } from './wallet-withdrawals.mjs';
import { handleWalletFedaPayVerification } from './wallet-payment-verification.mjs';

export const handleWalletRoutes = async ({ req, res, pathname, io }) => {
  if (await handleWalletHistoryRead({ req, res, pathname })) return true;

  if (await handleWalletMeRead({ req, res, pathname })) return true;

  if (await handleWalletDeposit({ req, res, pathname })) return true;

  if (await handleWalletWithdraw({ req, res, pathname })) return true;

  if (await handleWalletFedaPayVerification({ req, res, pathname, io })) return true;

  return false;
};
