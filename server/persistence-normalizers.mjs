/**
 * server/persistence-normalizers.mjs - Normalisateurs texte et chat sans etat.
 * `persistence.mjs` reexporte ces fonctions sans wrapper et conserve toutes
 * les Maps, les accès base et les orchestrations stateful.
 */
import { getNow, roundAmount } from './utils.mjs';
import { MAX_TRACKED_WITHDRAWAL_KEYS, MAX_TRACKED_WINNINGS_KEYS } from './persistence-limits.mjs';

/**
 * Sanitize user input to prevent XSS attacks
 * Removes HTML tags, javascript: protocols, and event handlers
 */
export const sanitizeText = (input) => {
  if (!input) return '';
  return String(input)
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<svg[\s\S]*?\/>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<iframe[\s\S]*?\/>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<object[\s\S]*?\/>/gi, '')
    .replace(/<embed[\s\S]*?\/?>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/javascript:/gi, '')
    .replace(/vbscript:/gi, '')
    .replace(/data:(?!image\/)/gi, '')
    .replace(/on\w+\s*=/gi, '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .trim()
    .slice(0, 5000);
};

/**
 * Evict oldest entries from a Map if it exceeds the cap.
 * @param {Map} map
 * @param {number} cap
 */
export const evictOldest = (map, cap) => {
  if (map.size <= cap) return;
  const toDelete = map.size - cap;
  let deleted = 0;
  for (const key of map.keys()) {
    if (deleted >= toDelete) break;
    map.delete(key);
    deleted++;
  }
};

/**
 * Normalize a pseudo for case-insensitive, whitespace-insensitive lookup.
 * @param {string} value - Raw pseudo string
 * @returns {string} Trimmed, lowercased pseudo
 */
export const normalizePseudoKey = (value) => value.trim().toLowerCase();
/**
 * Normalize an email for case-insensitive lookup.
 * @param {string} value - Raw email string
 * @returns {string} Trimmed, lowercased email
 */
export const normalizeEmailKey = (value) => value.trim().toLowerCase();
/**
 * Normalize a phone number by stripping all non-digit characters.
 * @param {string} value - Raw phone string
 * @returns {string} Digits-only phone key
 */
export const normalizePhoneKey = (value) => value.replace(/\D/g, '');
export const normalizeGameIdKey = (value) => String(value || '').trim().toLowerCase();

export const normalizeWalletSnapshot = (wallet) => ({
  cashBalance: roundAmount(wallet?.cashBalance ?? 0),
  bonusBalance: roundAmount(wallet?.bonusBalance ?? 0),
  lockedBalance: roundAmount(wallet?.lockedBalance ?? 0),
  pendingWinnings: roundAmount(wallet?.pendingWinnings ?? 0),
  lockedEntries: wallet?.lockedEntries && typeof wallet.lockedEntries === 'object' ? wallet.lockedEntries : {},
  transactions: Array.isArray(wallet?.transactions) ? wallet.transactions : [],
  // Cles d'idempotence conservees dans le wallet, hors historique plafonne.
  winningsKeys: Array.isArray(wallet?.winningsKeys) ? wallet.winningsKeys.slice(-MAX_TRACKED_WINNINGS_KEYS) : [],
  withdrawalKeys: Array.isArray(wallet?.withdrawalKeys) ? wallet.withdrawalKeys.slice(-MAX_TRACKED_WITHDRAWAL_KEYS) : [],
  // Files de reconciliation : elles doivent survivre a toute normalisation.
  payoutsEnAttente: Array.isArray(wallet?.payoutsEnAttente) ? wallet.payoutsEnAttente : [],
  retraitCumul: Array.isArray(wallet?.retraitCumul) ? wallet.retraitCumul : [],
});

export const DEFAULT_TRUST_SCORE = 100;
export const DEFAULT_LEVEL_CODM = 1;

/** Lit un nombre en respectant un 0 VOLONTAIRE. */
export const numberOr = (value, fallback) => {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const sanitizeUserPayload = (payload) => {
  if (!payload) return null;
  const wallet = normalizeWalletSnapshot(payload.wallet);
  return {
    ...payload,
    wallet,
    walletBalance: roundAmount(wallet.cashBalance + wallet.bonusBalance),
    trustScore: numberOr(payload.trustScore, DEFAULT_TRUST_SCORE),
    levelCODM: numberOr(payload.levelCODM, DEFAULT_LEVEL_CODM),
  };
};

export const sanitizePublicUserPayload = (payload) => {
  if (!payload) return null;
  // Serment et champs internes absents de la vitrine publique.
  const {
    wallet: _wallet,
    walletBalance: _walletBalance,
    email: _email,
    phone: _phone,
    legal: _legal,
    covenant: _covenant,
    ...publicFields
  } = payload;
  return {
    ...publicFields,
    trustScore: numberOr(payload.trustScore, DEFAULT_TRUST_SCORE),
    levelCODM: numberOr(payload.levelCODM, DEFAULT_LEVEL_CODM),
  };
};

export const normalizeChatParticipants = (participants) =>
  [...new Set((Array.isArray(participants) ? participants : []).map((entry) => `${entry || ''}`.trim()).filter(Boolean))];

export const normalizeChatChannelPayload = (channel) => {
  const createdAt = channel?.createdAt || channel?.created_at || getNow();
  const updatedAt = channel?.updatedAt || channel?.updated_at || channel?.lastMessageAt || createdAt;
  return {
    id: `${channel?.id || ''}`.trim(),
    type: channel?.type || 'private',
    name: `${channel?.name || 'Canal ZOYD'}`.trim(),
    participants: normalizeChatParticipants(channel?.participants),
    unreadCount: Number(channel?.unreadCount || 0),
    lastMessageAt: channel?.lastMessageAt,
    isMuted: Boolean(channel?.isMuted),
    scope: channel?.scope === 'public' ? 'public' : 'participants',
    inbox: channel?.inbox === 'all' ? 'all' : 'participants',
    createdAt, updatedAt,
  };
};

export const normalizeChatMessagePayload = (message) => ({
  id: `${message?.id || ''}`.trim(),
  channelId: `${message?.channelId || message?.channel_id || ''}`.trim(),
  channelType: message?.channelType || message?.channel_type || 'private',
  senderId: `${message?.senderId || message?.sender_id || ''}`.trim(),
  senderPseudo: `${message?.senderPseudo || message?.sender_pseudo || 'ZOYD'}`.trim(),
  senderAvatar: message?.senderAvatar || message?.sender_avatar,
  text: sanitizeText(`${message?.text || ''}`.trim()),
  timestamp: message?.timestamp || message?.created_at || getNow(),
  isSystem: Boolean(message?.isSystem || message?.is_system),
  isDeleted: Boolean(message?.isDeleted || message?.is_deleted),
  replyTo: message?.replyTo || message?.reply_to,
});
