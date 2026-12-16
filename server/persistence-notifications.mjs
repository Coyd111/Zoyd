/**
 * server/persistence-notifications.mjs - Etat memoire de l'agregat notifications.
 * Les deux registres ont ici leur unique proprietaire, sans import de facade.
 */
import crypto from 'node:crypto';
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { getNow } from './utils.mjs';
import { sbFire, sbUpsert } from './persistence-supabase.mjs';

const log = createLogger('persistence');
const memoryNotifications = new Map(); // id -> notification
const memoryUnreadByUser = new Map();  // userId -> Set<notificationId> (O(1) unread lookups)

export const hydrateNotificationCollections = (notifs) => {
  for (const n of notifs) {
    memoryNotifications.set(n.id, {
      id: n.id, userId: n.user_id, type: n.type, title: n.title,
      message: n.message, priority: n.priority, actionUrl: n.action_url,
      metadata: n.metadata, isRead: n.is_read, createdAt: n.created_at,
    });
    if (!n.is_read) {
      if (!memoryUnreadByUser.has(n.user_id)) memoryUnreadByUser.set(n.user_id, new Set());
      memoryUnreadByUser.get(n.user_id).add(n.id);
    }
  }
};

export const clearNotificationCollections = () => {
  memoryNotifications.clear();
  memoryUnreadByUser.clear();
};

export const deleteNotificationsForUser = (userId) => {
  for (const [id, n] of memoryNotifications) {
    if (n.userId === userId) memoryNotifications.delete(id);
  }
  memoryUnreadByUser.delete(userId);
};

export const createNotification = (userId, type, title, message, priority, actionUrl, metadata) => {
  const id = `NOTIF-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().substring(0, 4)}`;
  const now = getNow();
  const notification = { id, userId, type, title, message, priority, actionUrl, metadata, isRead: false, createdAt: now };

  memoryNotifications.set(id, notification);
  // Update per-user unread index
  if (!memoryUnreadByUser.has(userId)) memoryUnreadByUser.set(userId, new Set());
  memoryUnreadByUser.get(userId).add(id);

  sbFire('createNotification', () => sbUpsert('user_notifications', {
    id, user_id: userId, type, title, message, priority,
    action_url: actionUrl || null, metadata: metadata || null,
    is_read: false, created_at: now,
  }));

  return notification;
};

// O(1) per-user unread lookup via index
export const getUnreadNotificationsForUser = (userId) => {
  const unreadIds = memoryUnreadByUser.get(userId);
  if (!unreadIds) return [];
  const results = [];
  for (const id of unreadIds) {
    const n = memoryNotifications.get(id);
    if (n && !n.isRead) results.push(n);
  }
  return results;
};

export const markNotificationAsRead = (userId, notificationId) => {
  const n = memoryNotifications.get(notificationId);
  if (!n || n.userId !== userId) return false;
  n.isRead = true;
  memoryNotifications.set(notificationId, n);
  memoryUnreadByUser.get(userId)?.delete(notificationId);
  if (supabase) supabase.from('user_notifications').update({ is_read: true }).eq('id', notificationId).then(() => {}).catch((err) => log.warn('Échec de synchronisation : marquage de la notification comme lue', { notificationId, error: err.message }));
  return true;
};

export const markAllNotificationsAsRead = (userId) => {
  let count = 0;
  const unreadIds = memoryUnreadByUser.get(userId);
  if (unreadIds) {
    for (const id of unreadIds) {
      const n = memoryNotifications.get(id);
      if (n && !n.isRead) { n.isRead = true; memoryNotifications.set(id, n); count++; }
    }
    unreadIds.clear();
  }
  if (supabase && count > 0) supabase.from('user_notifications').update({ is_read: true }).eq('user_id', userId).eq('is_read', false).then(() => {}).catch((err) => log.warn('Échec de synchronisation : marquage de toutes les notifications comme lues', { userId, error: err.message }));
  return count;
};

/** Purge du timer memoire : retire aussi les index de non-lus, comme avant. */
export const purgeNotificationsForMemoryCleanupTimer = (cutoff30d) => {
  for (const [id, notif] of memoryNotifications) {
    if (notif.createdAt && notif.createdAt < cutoff30d && notif.isRead) {
      memoryNotifications.delete(id);
      const userUnread = memoryUnreadByUser.get(notif.userId);
      if (userUnread) userUnread.delete(id);
    }
  }
};

export const cleanupMemoryNotifications = () => {
  const maxAge = 30 * 24 * 60 * 60 * 1000; // 30 days
  const cutoff = new Date(Date.now() - maxAge).toISOString();
  for (const [id, n] of memoryNotifications) {
    if (n.isRead && n.createdAt < cutoff) memoryNotifications.delete(id);
  }
};
