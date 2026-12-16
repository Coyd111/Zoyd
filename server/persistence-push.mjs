/**
 * server/persistence-push.mjs - Souscriptions Web Push et leur unique Map.
 */
import { getNow } from './utils.mjs';
import { evictOldest } from './persistence-normalizers.mjs';
import { sbDelete, sbFire, sbUpsert } from './persistence-supabase.mjs';

const memoryPushSubscriptions = new Map();
const MAX_PUSH_SUBSCRIPTIONS = 50000;

export const hydratePushSubscriptions = (subs) => {
  for (const s of subs) {
    // P9 C1 (audit-3) : fusionner la colonne user_id dans le payload memoire.
    memoryPushSubscriptions.set(s.endpoint, { ...s.payload, userId: s.user_id });
  }
};

export const clearPushSubscriptions = () => memoryPushSubscriptions.clear();

export const deletePushSubscriptionsForUser = (userId) => {
  for (const [endpoint, sub] of memoryPushSubscriptions) {
    if (sub?.userId === userId || sub?.user_id === userId) memoryPushSubscriptions.delete(endpoint);
  }
};

export const upsertPushSubscription = (userId, subscription) => {
  evictOldest(memoryPushSubscriptions, MAX_PUSH_SUBSCRIPTIONS);
  // Le userId doit vivre DANS le payload memoire : la resolution utilisateur
  // et la purge de compte filtrent sur ce champ, pas seulement sur la colonne.
  memoryPushSubscriptions.set(subscription.endpoint, { ...subscription, userId });
  sbFire('upsertPushSubscription', () => sbUpsert('push_subscriptions', { user_id: userId, endpoint: subscription.endpoint, payload: subscription, updated_at: getNow() }));
};

export const removePushSubscription = (endpoint) => {
  memoryPushSubscriptions.delete(endpoint);
  sbFire('removePushSubscription', () => sbDelete('push_subscriptions', { endpoint }));
};

export const getPushSubscriptionsForUser = (userId) => {
  const subs = [];
  for (const payload of memoryPushSubscriptions.values()) {
    if (payload.userId === userId || payload.user_id === userId) subs.push(payload);
  }
  return subs;
};

export const countPushSubscriptions = () => memoryPushSubscriptions.size;
