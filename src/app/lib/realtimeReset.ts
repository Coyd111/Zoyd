/**
 * realtimeReset - registre SANS import pour la purge du temps reel.
 *
 * Pourquoi : sessionReset doit pouvoir deconnecter un socket deja charge,
 * sans importer Socket.IO sur les pages publiques. Si le store temps reel
 * n'a jamais ete charge, aucun socket n'existe et il n'y a rien a purger.
 *
 * INVARIANT : l'appel reste synchrone quand le store est charge. La purge
 * ne doit pas attendre un import dynamique avant une reconnexion.
 */
type RealtimeResetHandler = () => void;

let resetHandler: RealtimeResetHandler | null = null;

export const setRealtimeResetHandler = (handler: RealtimeResetHandler | null) => {
  resetHandler = typeof handler === 'function' ? handler : null;
};

export const resetRealtimeSession = (): void => {
  if (!resetHandler) return;
  try {
    resetHandler();
  } catch {
    // Une purge du temps reel ne doit pas empecher la purge des autres stores.
  }
};
