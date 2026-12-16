/**
 * server/persistence-chat.mjs - Etat memoire et persistance de l'agregat chat.
 * Les trois Maps ont ici leur unique proprietaire. Aucun import de la facade
 * persistence.mjs : les dependances feuilles sont appelees directement.
 */
import { makeError, getNow } from './utils.mjs';
import { withChannelMutex } from './mutex.mjs';
import { sbFire, sbUpsert } from './persistence-supabase.mjs';
import {
  normalizeChatChannelPayload,
  normalizeChatMessagePayload,
} from './persistence-normalizers.mjs';

const memoryChatChannels = new Map();
const MAX_CHAT_CHANNELS = 1000;
const memoryChatMessages = new Map(); // channelId -> message[]
const memoryChatReads = new Map();    // `${channelId}:${userId}` -> readAt

/** Rehydrate les collections chat sans partager leurs Maps avec la facade. */
export const hydrateChatCollections = ({ channels, messages }) => {
  for (const ch of channels) {
    memoryChatChannels.set(ch.id, normalizeChatChannelPayload(ch.payload));
  }

  const byChannel = new Map();
  for (const msg of messages.reverse()) {
    const parsed = normalizeChatMessagePayload(msg.payload);
    if (!byChannel.has(msg.channel_id)) byChannel.set(msg.channel_id, []);
    byChannel.get(msg.channel_id).push(parsed);
  }
  for (const [chId, msgs] of byChannel) {
    memoryChatMessages.set(chId, msgs);
  }
};

export const clearChatCollections = () => {
  memoryChatChannels.clear();
  memoryChatMessages.clear();
  memoryChatReads.clear();
};

export const getChatMemoryStats = () => ({
  channels: memoryChatChannels.size,
  messageChannels: memoryChatMessages.size,
  reads: memoryChatReads.size,
});

/** Retire les lectures et anonymise les messages d'un compte supprime. */
export const anonymizeChatMessagesForUser = (userId) => {
  for (const key of [...memoryChatReads.keys()]) {
    if (key.endsWith(`:${userId}`)) memoryChatReads.delete(key);
  }
  const anonymizedRows = [];
  for (const [chId, msgs] of memoryChatMessages) {
    for (const m of msgs) {
      if (m.senderId === userId) {
        m.senderPseudo = 'Joueur supprimé';
        m.senderAvatar = undefined;
        anonymizedRows.push({ id: m.id, channel_id: chId, payload: m });
      }
    }
  }
  return anonymizedRows;
};

export const getChatChannelById = (channelId) => channelId ? memoryChatChannels.get(channelId) || null : null;

export const getChatChannelsForUser = (userId) => {
  const channels = [];
  for (const channel of memoryChatChannels.values()) {
    if (channel.inbox === 'all' || channel.participants.includes(userId)) {
      channels.push({ ...channel, unreadCount: getUnreadCountForUser(channel.id, userId) });
    }
  }
  return channels;
};

export const upsertChatChannel = (channel) => {
  const existing = getChatChannelById(channel.id);
  const next = normalizeChatChannelPayload({ ...existing, ...channel });
  memoryChatChannels.set(next.id, next);

  // Evict oldest entries when limit is exceeded
  if (memoryChatChannels.size > MAX_CHAT_CHANNELS) {
    const entries = [...memoryChatChannels.entries()]
      .sort((a, b) => new Date(a[1].updatedAt || 0) - new Date(b[1].updatedAt || 0));
    const toEvict = entries.slice(0, memoryChatChannels.size - MAX_CHAT_CHANNELS);
    for (const [id] of toEvict) {
      if (id === 'global') continue;
      memoryChatChannels.delete(id);
    }
  }

  sbFire('upsertChatChannel', () => sbUpsert('chat_channels', { id: next.id, type: next.type, payload: next, created_at: next.createdAt, updated_at: next.updatedAt }));
  return next;
};

export const appendChatMessage = async (message) => {
  return withChannelMutex(message.channelId, async () => {
    const channel = getChatChannelById(message.channelId);
    if (!channel) throw makeError('CHANNEL_NOT_FOUND', 'Canal de discussion introuvable.');

    const nextMessage = normalizeChatMessagePayload({
      ...message, channelType: message.channelType || channel.type, timestamp: message.timestamp || getNow(),
    });

    const msgs = memoryChatMessages.get(nextMessage.channelId) || [];
    msgs.push(nextMessage);
    if (msgs.length > 500) msgs.splice(0, msgs.length - 500);
    memoryChatMessages.set(nextMessage.channelId, msgs);

    sbFire('appendChatMessage', () => sbUpsert('chat_messages', { id: nextMessage.id, channel_id: nextMessage.channelId, payload: nextMessage, created_at: nextMessage.timestamp }));
    upsertChatChannel({ ...channel, lastMessageAt: nextMessage.timestamp, updatedAt: nextMessage.timestamp });

    return nextMessage;
  });
};

export const getChatMessagesForChannel = (channelId, limit = 200, userId) => {
  if (userId) {
    const channel = memoryChatChannels.get(channelId);
    if (!channel) return [];
    const members = channel.members || [];
    const isMember = channel.type === 'global' || members.includes(userId);
    if (!isMember) return [];
  }
  const msgs = memoryChatMessages.get(channelId) || [];
  return msgs.slice(-Math.max(1, Number(limit || 200)));
};

export const markChatChannelRead = async (channelId, userId, readAt = getNow()) => {
  return withChannelMutex(channelId, () => {
    memoryChatReads.set(`${channelId}:${userId}`, readAt);
    if (memoryChatReads.size > 50000) {
      const oldest = memoryChatReads.keys().next().value;
      memoryChatReads.delete(oldest);
    }
    sbFire('markChatChannelRead', () => sbUpsert('chat_reads', { channel_id: channelId, user_id: userId, read_at: readAt }));
    return { channelId, userId, readAt };
  });
};

export const getUnreadCountForUser = (channelId, userId) => {
  const readAt = memoryChatReads.get(`${channelId}:${userId}`) || '1970-01-01T00:00:00.000Z';
  const msgs = memoryChatMessages.get(channelId) || [];
  return msgs.filter((m) => m.timestamp > readAt && m.senderId !== userId).length;
};

export const ensureGlobalChatChannel = () =>
  upsertChatChannel({
    id: 'global', type: 'global', name: 'Chat Global ZOYD',
    participants: [], unreadCount: 0, isMuted: false,
    scope: 'public', inbox: 'all', createdAt: getNow(), updatedAt: getNow(),
  });

export const cleanupMemoryChatReads = () => {
  const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
  const cutoff = new Date(Date.now() - maxAge).toISOString();
  for (const [key, readAt] of memoryChatReads) {
    if (readAt < cutoff) memoryChatReads.delete(key);
  }
};

export const getMemoryChatChannels = () => memoryChatChannels;
