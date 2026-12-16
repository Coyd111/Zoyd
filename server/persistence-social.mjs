/**
 * server/persistence-social.mjs - Demandes d'ami, amitie et blocages.
 * Les registres ont ici leur unique proprietaire. Le store utilisateur reste
 * dans persistence.mjs et est injecte une fois, sans import de la facade.
 */
import crypto from 'node:crypto';
import { getNow, makeError } from './utils.mjs';
import { evictOldest } from './persistence-normalizers.mjs';
import { sbDelete, sbFire, sbUpsert } from './persistence-supabase.mjs';

const memoryFriendRequests = new Map();
const MAX_FRIEND_REQUESTS = 50000;
const memoryFriendships = new Set();   // `${uid1}:${uid2}`
const memoryFriendshipsByUser = new Map(); // userId -> Set<friendId> (O(1) lookups)
const memoryUserBlocks = new Set();    // `${blocker}:${blocked}`
const memoryBlocksByUser = new Map();  // userId -> Set<blockedId> (O(1) lookups)

let getUserById = () => null;
let getPublicUserById = () => null;

export const configureSocialUserResolvers = (resolvers) => {
  getUserById = resolvers.getUserById;
  getPublicUserById = resolvers.getPublicUserById;
};

export const hydrateSocialCollections = ({ friendReqs, friendships, blocks }) => {
  for (const fr of friendReqs) {
    memoryFriendRequests.set(fr.id, fr);
  }
  for (const f of friendships) {
    memoryFriendships.add(`${f.user_id_1}:${f.user_id_2}`);
    if (!memoryFriendshipsByUser.has(f.user_id_1)) memoryFriendshipsByUser.set(f.user_id_1, new Set());
    memoryFriendshipsByUser.get(f.user_id_1).add(f.user_id_2);
  }
  for (const b of blocks) {
    memoryUserBlocks.add(`${b.blocker_id}:${b.blocked_id}`);
    if (!memoryBlocksByUser.has(b.blocker_id)) memoryBlocksByUser.set(b.blocker_id, new Set());
    memoryBlocksByUser.get(b.blocker_id).add(b.blocked_id);
  }
};

export const clearSocialCollections = () => {
  memoryFriendRequests.clear();
  memoryFriendships.clear();
  memoryFriendshipsByUser.clear();
  memoryUserBlocks.clear();
  memoryBlocksByUser.clear();
};

export const deleteSocialDataForUser = (userId) => {
  for (const [id, fr] of memoryFriendRequests) {
    if (fr.sender_id === userId || fr.target_id === userId) memoryFriendRequests.delete(id);
  }
  for (const pair of [...memoryFriendships]) {
    if (pair.startsWith(`${userId}:`) || pair.endsWith(`:${userId}`)) memoryFriendships.delete(pair);
  }
  memoryFriendshipsByUser.delete(userId);
  for (const [, set] of memoryFriendshipsByUser) set.delete(userId);
  for (const pair of [...memoryUserBlocks]) {
    if (pair.startsWith(`${userId}:`) || pair.endsWith(`:${userId}`)) memoryUserBlocks.delete(pair);
  }
  memoryBlocksByUser.delete(userId);
  for (const [, set] of memoryBlocksByUser) set.delete(userId);
};

/** Purge du timer memoire (>30 jours, demande deja traitee), inchangee. */
export const purgeFriendRequestsForMemoryCleanupTimer = (cutoff30d) => {
  for (const [id, req] of memoryFriendRequests) {
    if (req.timestamp && req.timestamp < cutoff30d && req.status !== 'pending') {
      memoryFriendRequests.delete(id);
    }
  }
};

/**
 * Demandes d'ami RECUES par ce joueur, normalisees pour le front.
 * Seul le destinataire peut repondre : les demandes sortantes ne sont pas
 * exposees comme des actions a accepter.
 */
export const getFriendRequestsForUser = (userId) => {
  const results = [];
  for (const fr of memoryFriendRequests.values()) {
    if (fr.target_id !== userId) continue;
    const sender = getPublicUserById(fr.sender_id);
    results.push({
      id: fr.id,
      senderId: fr.sender_id,
      targetId: fr.target_id,
      senderPseudo: sender?.pseudo || 'Joueur',
      senderAvatar: sender?.avatar,
      status: fr.status,
      message: fr.message,
      timestamp: fr.created_at || fr.createdAt || getNow(),
    });
  }
  return results;
};

// O(1) per-user friendship lookup via index
export const getFriendsForUser = (userId) => {
  const friendIds = memoryFriendshipsByUser.get(userId);
  if (!friendIds) return [];
  const friends = [];
  for (const friendId of friendIds) {
    const user = getPublicUserById(friendId);
    if (user) friends.push(user);
  }
  return friends;
};

// O(1) per-user block lookup via index
export const getBlockedUsers = (userId) => {
  const blockedIds = memoryBlocksByUser.get(userId);
  return blockedIds ? [...blockedIds] : [];
};

export const sendFriendRequest = (senderId, targetId, message) => {
  if (senderId === targetId) throw makeError('INVALID_REQUEST', 'Impossible de s’ajouter soi-même.');
  const target = getUserById(targetId);
  if (!target) throw makeError('USER_NOT_FOUND', 'Utilisateur introuvable.');

  for (const fr of memoryFriendRequests.values()) {
    if ((fr.sender_id === senderId && fr.target_id === targetId) || (fr.sender_id === targetId && fr.target_id === senderId)) {
      if (fr.status === 'accepted') throw makeError('ALREADY_FRIENDS', 'Vous êtes déjà amis.');
      if (fr.status === 'pending') throw makeError('REQUEST_PENDING', 'Une demande est déjà en attente.');
    }
  }

  const id = `FR-${crypto.randomUUID()}`;
  const now = getNow();
  const record = { id, sender_id: senderId, target_id: targetId, status: 'pending', message: message || null, created_at: now, updated_at: now };

  memoryFriendRequests.set(id, record);
  evictOldest(memoryFriendRequests, MAX_FRIEND_REQUESTS);
  sbFire('sendFriendRequest', () => sbUpsert('friend_requests', record));
  return { id, senderId, targetId, status: 'pending', message, timestamp: now };
};

export const acceptFriendRequest = (requestId, userId) => {
  const req = memoryFriendRequests.get(requestId);
  if (!req) throw makeError('NOT_FOUND', 'Demande introuvable.');
  if (req.target_id !== userId) throw makeError('UNAUTHORIZED', 'Non autorisé.');

  req.status = 'accepted';
  req.updated_at = getNow();
  memoryFriendRequests.set(requestId, req);
  memoryFriendships.add(`${req.sender_id}:${req.target_id}`);
  memoryFriendships.add(`${req.target_id}:${req.sender_id}`);

  // Update per-user friendship index
  if (!memoryFriendshipsByUser.has(req.sender_id)) memoryFriendshipsByUser.set(req.sender_id, new Set());
  if (!memoryFriendshipsByUser.has(req.target_id)) memoryFriendshipsByUser.set(req.target_id, new Set());
  memoryFriendshipsByUser.get(req.sender_id).add(req.target_id);
  memoryFriendshipsByUser.get(req.target_id).add(req.sender_id);

  sbFire('acceptFriendRequest', () => sbUpsert('friend_requests', req));
  sbFire('acceptFriendRequest', () => sbUpsert('friendships', { user_id_1: req.sender_id, user_id_2: req.target_id, created_at: getNow() }));
  sbFire('acceptFriendRequest', () => sbUpsert('friendships', { user_id_1: req.target_id, user_id_2: req.sender_id, created_at: getNow() }));

  // Le profil public du demandeur est le meme que celui servi par la liste
  // d'amis : aucun wallet, email, telephone ou champ legal interne ne sort.
  return getPublicUserById(req.sender_id);
};

export const declineFriendRequest = (requestId, userId) => {
  const req = memoryFriendRequests.get(requestId);
  if (!req) throw makeError('NOT_FOUND', 'Demande introuvable.');
  if (req.target_id !== userId) throw makeError('UNAUTHORIZED', 'Non autorisé.');
  req.status = 'declined';
  req.updated_at = getNow();
  memoryFriendRequests.set(requestId, req);
  sbFire('declineFriendRequest', () => sbUpsert('friend_requests', req));
};

export const removeFriend = (userId, friendId) => {
  memoryFriendships.delete(`${userId}:${friendId}`);
  memoryFriendships.delete(`${friendId}:${userId}`);
  // Update per-user friendship index
  memoryFriendshipsByUser.get(userId)?.delete(friendId);
  memoryFriendshipsByUser.get(friendId)?.delete(userId);
  sbFire('removeFriend', () => sbDelete('friendships', { user_id_1: userId, user_id_2: friendId }));
  sbFire('removeFriend', () => sbDelete('friendships', { user_id_1: friendId, user_id_2: userId }));

  for (const [id, fr] of memoryFriendRequests) {
    if ((fr.sender_id === userId && fr.target_id === friendId) || (fr.sender_id === friendId && fr.target_id === userId)) {
      memoryFriendRequests.delete(id);
    }
  }
};

export const blockUser = (blockerId, blockedId) => {
  if (blockerId === blockedId) throw makeError('SELF_BLOCK', 'Impossible de se bloquer soi-même.');
  removeFriend(blockerId, blockedId);
  memoryUserBlocks.add(`${blockerId}:${blockedId}`);
  // Update per-user block index
  if (!memoryBlocksByUser.has(blockerId)) memoryBlocksByUser.set(blockerId, new Set());
  memoryBlocksByUser.get(blockerId).add(blockedId);
  sbFire('blockUser', () => sbUpsert('user_blocks', { blocker_id: blockerId, blocked_id: blockedId, created_at: getNow() }));
};

export const unblockUser = (blockerId, blockedId) => {
  memoryUserBlocks.delete(`${blockerId}:${blockedId}`);
  memoryBlocksByUser.get(blockerId)?.delete(blockedId);
  sbFire('unblockUser', () => sbDelete('user_blocks', { blocker_id: blockerId, blocked_id: blockedId }));
};

export const cleanupMemoryFriendRequests = () => {
  const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
  const cutoff = new Date(Date.now() - maxAge).toISOString();
  for (const [id, fr] of memoryFriendRequests) {
    if ((fr.status === 'declined' || fr.status === 'cancelled') && fr.created_at < cutoff) {
      memoryFriendRequests.delete(id);
    }
  }
};
