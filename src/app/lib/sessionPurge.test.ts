import { describe, it, expect, beforeEach, vi } from 'vitest';
import { purgeSessionStores, setSessionPurgeHandler } from './sessionPurge';

/**
 * Le registre de purge remplace l'import dynamique de `sessionReset`.
 *
 * Risque ACCEPTÉ quand on a retiré l'import dynamique : si l'enregistrement
 * n'a pas lieu, `purgeSessionStores()` ne fait RIEN, et le solde, les matchs,
 * le chat et les amis du compte précédent restent visibles pour le joueur qui
 * se connecte ensuite. Un test qui vérifie seulement « ça ne jette pas » ne
 * prouverait rien : il faut prouver que la purge appelle EFFECTIVEMENT le
 * gestionnaire, et qu'elle reste synchrone.
 */
describe('registre de purge de session', () => {
  let calls: number;

  beforeEach(() => {
    calls = 0;
    setSessionPurgeHandler(() => {
      calls += 1;
    });
  });

  it('appelle bien le gestionnaire enregistre', () => {
    purgeSessionStores();
    expect(calls).toBe(1);
  });

  it('est synchrone : la purge a eu lieu AVANT le retour', () => {
    // Une purge asynchrone ouvrirait une fenêtre où une reconnexion
    // rapide ecrirait ses propres donnees avant que l'ancienne session soit
    // effacee.
    purgeSessionStores();
    expect(calls).toBe(1);
  });

  it('ne jette pas quand aucun gestionnaire n est branche', () => {
    setSessionPurgeHandler(null);
    expect(() => purgeSessionStores()).not.toThrow();
  });

  it('absorbe une purge ratee sans masquer l erreur d origine', () => {
    // Le declencheur est un 401 : une exception ici remonterait dans le
    // `catch` de la requete et masquerait la vraie cause.
    setSessionPurgeHandler(() => {
      throw new Error('store indisponible');
    });
    expect(() => purgeSessionStores()).not.toThrow();
  });

  it('accepte de desenregistrer', () => {
    setSessionPurgeHandler(null);
    purgeSessionStores();
    expect(calls).toBe(0);
  });
});

describe('branche applicative de la purge', () => {
  it('le runtime prive enregistre la vraie purge', async () => {
    // `resetModules` donne un graphe de modules neuf : il faut importer le
    // registre ET le module prive DANS ce graphe. Importer le registre en
    // haut de fichier donnerait une autre instance que celle dans laquelle
    // le module prive s'enregistre.
    vi.resetModules();
    const purge = await import('./sessionPurge');
    purge.setSessionPurgeHandler(null);

    await import('./sessionResetRegistration');
    const { useWalletStore } = await import('../stores/walletStore');

    // Le solde du compte précédent : c'est LA donnée qui ne doit jamais
    // survivre à un changement de compte. (`resetAllSessionStores` ne touche
    // pas l'auth — c'est le rôle de `logout()`.)
    useWalletStore.setState({ cashBalance: 999, bonusBalance: 42, lockedBalance: 7 });
    expect(useWalletStore.getState().cashBalance).toBe(999);

    // Si l'enregistrement n'avait pas eu lieu, ce purgeSessionStores() ne
    // ferait RIEN et le solde fantome resterait visible.
    purge.purgeSessionStores();

    const apres = useWalletStore.getState();
    expect(apres.cashBalance).toBe(0);
    expect(apres.bonusBalance).toBe(0);
    expect(apres.lockedBalance).toBe(0);
  });

  /**
   * F3 - les conséquences précises de la purge dupliquée de `useLogout`.
   *
   * La copie locale oubliait : les maps par-utilisateur du store tournois
   * (le compte suivant voyait « ta position » d'un tournoi qu'il n'a jamais
   * joué, et son inscription était bloquée), et la file de signalements
   * (`reports`) lue par le dashboard admin. Ce test verrouille que
   * `resetAllSessionStores` — le point d'entrée unique désormais utilisé par
   * `useLogout` — n'oublie AUCUN de ces champs, si le module devait être
   * retrimé un jour.
   */
  it('resetAllSessionStores ne laisse survivre ni les maps d appelant ni la file de signalements', async () => {
    vi.resetModules();
    const { resetAllSessionStores } = await import('./sessionReset');
    const { useTournamentStore } = await import('../../features/tournament/stores/tournamentStore');
    const { useFriendsStore } = await import('../stores/friendsStore');

    // État du compte précédent : inscrit + slot d'arbitre + signalements.
    useTournamentStore.setState({
      callerEntryByTournament: { 'T-1': 'entry-A' },
      callerArbiterSlotByTournament: { 'T-1': 2 },
      openArbiterSlotsByTournament: { 'T-1': 3 },
    });
    useFriendsStore.setState({
      reports: [{
        id: 'R-1',
        targetId: 'u9',
        reason: 'other',
        description: 'signalement de test',
        timestamp: '2026-01-01T00:00:00.000Z',
        status: 'pending',
      }],
      pendingId: 'R-1',
    });

    resetAllSessionStores();

    const tournaments = useTournamentStore.getState();
    expect(tournaments.callerEntryByTournament).toEqual({});
    expect(tournaments.callerArbiterSlotByTournament).toEqual({});
    expect(tournaments.openArbiterSlotsByTournament).toEqual({});
    const friends = useFriendsStore.getState();
    expect(friends.reports).toEqual([]);
    expect(friends.pendingId).toBeNull();
  });

  it('realtimeReset deconnecte un socket deja charge sans importer Socket.IO', async () => {
    // `realtimeReset` est un registre FEUILLE : sessionReset peut purger le
    // temps reel sans importer Socket.IO. Teste directement ici, sans dependre
    // du partage d'instance ESM entre modules sous `vi.resetModules()`.
    vi.resetModules();
    const realtime = await import('./realtimeReset');
    const disconnect = vi.fn();
    realtime.setRealtimeResetHandler(disconnect);

    realtime.resetRealtimeSession();
    expect(disconnect).toHaveBeenCalledTimes(1);

    // Desenregistrement : la purge suivante est silencieuse, sans throw.
    realtime.setRealtimeResetHandler(null);
    expect(() => realtime.resetRealtimeSession()).not.toThrow();

    // Une purge ratee ne doit jamais masquer l'erreur d'origine (401).
    realtime.setRealtimeResetHandler(() => { throw new Error('socket indisponible'); });
    expect(() => realtime.resetRealtimeSession()).not.toThrow();
    realtime.setRealtimeResetHandler(null);
  });
});