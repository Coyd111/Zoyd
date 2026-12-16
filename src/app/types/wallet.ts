/**
 * Contrats feuilles du portefeuille partages entre le client REST et le store.
 * Aucune dependance vers un store ou une API : ces types ne deplacent aucun etat.
 */
export type TransactionType =
  | 'deposit'
  | 'withdraw'
  | 'entry_fee'
  | 'prize_win'
  | 'refund'
  | 'arbitration_fee'
  | 'bonus'
  | 'referral'
  | 'penalty'
  | 'match_loss';

export type TransactionStatus = 'pending' | 'completed' | 'failed' | 'cancelled' | 'frozen';
