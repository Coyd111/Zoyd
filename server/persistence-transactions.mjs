/**
 * server/persistence-transactions.mjs - Idempotence des transactions FedaPay.
 */
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { makeError } from './utils.mjs';
import { sbDeleteStrict, sbInsert, sbSelect } from './persistence-supabase.mjs';

const log = createLogger('persistence');
const memoryProcessedTransactions = new Set();
const MAX_PROCESSED_TX = 10000;

export const hydrateProcessedTransactions = (processed) => {
  for (const row of processed) memoryProcessedTransactions.add(row.transaction_id);
};
export const clearProcessedTransactions = () => memoryProcessedTransactions.clear();

export const hasTransactionBeenProcessed = async (transactionId) => {
  if (memoryProcessedTransactions.has(transactionId)) return true;
  try {
    const rows = await sbSelect('processed_transactions', { transaction_id: transactionId }, 'transaction_id');
    if (rows && rows.length > 0) {
      memoryProcessedTransactions.add(transactionId);
      return true;
    }
  } catch { /* ignore — will be caught by rate limit or processing check */ }
  return false;
};

/**
 * Atomically claim a transaction for idempotent processing.
 * Checks memory first, then DB, and marks it as processed.
 * @param {string} transactionId - FedaPay transaction ID
 * @param {string} userId - User who initiated the transaction
 * @param {number} amountZC - Transaction amount in ZC
 * @returns {Promise<boolean>} True if newly claimed, false if already processed
 */
export const claimTransaction = async (transactionId, userId, amountZC) => {
  // Check memory cache first (fast path)
  if (memoryProcessedTransactions.has(transactionId)) return false;

  // Check DB as source of truth BEFORE adding to memory
  try {
    const rows = await sbSelect('processed_transactions', { transaction_id: transactionId }, 'transaction_id');
    if (rows && rows.length > 0) {
      memoryProcessedTransactions.add(transactionId);
      return false;
    }
  } catch { /* if DB check fails, proceed with memory-only dedup */ }

  // Now safe to add to memory and persist
  memoryProcessedTransactions.add(transactionId);
  if (memoryProcessedTransactions.size > MAX_PROCESSED_TX) {
    const first = memoryProcessedTransactions.values().next().value;
    memoryProcessedTransactions.delete(first);
  }
  // CRITIQUE : la revendication d'idempotence doit survivre au redémarrage.
  // Si l'ecriture echoue et qu'on la laisse en RAM, la même transaction
  // FedaPay est créditée une SECONDE fois au prochain boot.
  //
  // `insert` et non `upsert` : sur une cle primaire, l'upsert MET A JOUR la
  // ligne existante et renvoie donc succes. Deux instances concurrentes
  // passeraient toutes deux la revendication, et la seconde ecraserait la
  // premiere au lieu d'echouer — double credit. L'insert echoue (23505) sur
  // doublon, ce qui est le comportement voulu. Le verrou en memoire ne ferme
  // cette fenetre qu'a l'interieur d'un seul processus.
  const claimed = await sbInsert('processed_transactions', { transaction_id: transactionId, user_id: userId, amount_zc: amountZC });
  if (supabase && !claimed) {
    memoryProcessedTransactions.delete(transactionId);
    throw makeError('SERVER_BUSY', 'Vérification du paiement impossible, réessaie.');
  }
  return true;
};

/**
 * Release a claimed transaction (rollback when credit fails AFTER claim).
 * Without this, a failed credit leaves the tx marked processed and retry
 * would return TRANSACTION_ALREADY_PROCESSED with funds never credited.
 * @param {string} transactionId - FedaPay transaction ID
 */
export const releaseTransaction = async (transactionId) => {
  memoryProcessedTransactions.delete(transactionId);
  //
  // La suppression doit etre VERIFIEE, et rejouee.
  //
  // `sbDelete` journalisait l erreur sans la propager : la liberation
  // echouait donc EN SILENCE, la reservation restait en base, et un rejeu
  // du webhook repondait « deja traitee » — le joueur n etait JAMAIS
  // credite. L argent etait perdu, sans aucune dette visible.
  //
  // On rejoue la suppression (l echec est souvent transitoire : base
  // saturee, timeout), puis on journalise un CRITICAL avec de quoi
  // reconcilier a la main si elle echoue encore.
  if (!supabase) return;
  for (let tentative = 1; tentative <= 3; tentative += 1) {
    const ok = await sbDeleteStrict('processed_transactions', { transaction_id: transactionId });
    if (ok) return;
    if (tentative < 3) {
      await new Promise((r) => setTimeout(r, 200 * tentative));
    }
  }
  log.error('CRITICAL: libération de la reservation impossible — le credit sera bloque', {
    transactionId,
    hint: 'Rejouer le webhook après résolution, ou créditer le joueur à la main.',
  });
};
