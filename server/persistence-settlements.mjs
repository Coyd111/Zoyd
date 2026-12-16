/**
 * server/persistence-settlements.mjs - Idempotence des effets de reglement.
 */
const MAX_TRACKED_SETTLEMENT_KEYS = 500;
let getUserById = () => null;
let updateUserAccount = async () => null;

export const configureSettlementResolvers = (resolvers) => {
  getUserById = resolvers.getUserById;
  updateUserAccount = resolvers.updateUserAccount;
};

/**
 * Applique les effets de bord d'un reglement UNE FOIS par competition.
 * La cle vit dans le payload du compte et n'est pas perdue au redemarrage.
 */
export const applyUserSettlementOnce = async (userId, key, updater) => {
  if (!userId || !key) return null;
  if (!getUserById(userId)) return null;
  return await updateUserAccount(userId, (user) => {
    const deja = Array.isArray(user.settlementKeys) ? user.settlementKeys : [];
    if (deja.includes(key)) return user;
    const next = updater(structuredClone(user));
    next.settlementKeys = [...deja, key].slice(-MAX_TRACKED_SETTLEMENT_KEYS);
    return next;
  });
};
