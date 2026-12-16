/**
 * SessionCollectionsBootstrap - collections et polling propres a une session.
 *
 * Ce module est charge paresseusement par RootLayout UNIQUEMENT quand un
 * utilisateur est authentifie. Le visiteur anonyme ne paie donc ni les API
 * de collections, ni le store Socket.IO et ses dependances.
 *
 * INVARIANT : le polling n'est actif que si le socket n'est pas connecte.
 * Les deux actifs ensemble font se battre les listes et la cagnotte peut
 * reculer.
 * INVARIANT : chaque ecriture verifie l'identite attendue au moment de
 * l'ecriture, pas seulement au depart de la requete (garde multi-compte).
 * PIEGE : le socket diffuse des DELTAS, pas la collection ; la rehydratation
 * passe par replaceFromServer ici et par les handlers socket ailleurs.
 */
import { useEffect, useRef } from 'react';
import '../../lib/sessionResetRegistration';
import { useChatSessionBootstrap } from '../../hooks/useChatSessionBootstrap';
import { useWalletSessionBootstrap } from '../../hooks/useWalletSessionBootstrap';
import { useAuthStore } from '../../stores/authStore';
import { fetchAllMatchesFromDb, subscribeToMatches } from '../../../features/match/lib/matchApi';
import { useMatchStore } from '../../../features/match/stores/matchStore';
import { fetchServerTournaments, subscribeToTournaments } from '../../../features/tournament/lib/tournamentApi';
import { useTournamentStore } from '../../../features/tournament/stores/tournamentStore';
import { useSocketStore } from '../../stores/socketStore';

const SessionCollectionsBootstrap = () => {
  // Ces trois hooks d hydratation tournent APRES l evaluation de
  // `sessionResetRegistration` (import ci-dessus) : le gestionnaire de purge
  // est donc enregistre avant que wallet, chat ou collections n ecrivent.
  useChatSessionBootstrap();
  useWalletSessionBootstrap();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const userId = useAuthStore((state) => state.user?.id);
  const isSocketConnected = useSocketStore((state) => state.isConnected);
  const wasSocketConnectedRef = useRef(isSocketConnected);

  // Bootstrap des collections : une fois par identite. Le nettoyage joue au
  // changement de compte ou au demontage du composant authentifie.
  useEffect(() => {
    if (!isAuthenticated || !userId) return;

    const expectedUserId = userId;
    const ecrireSiMemeCompte = (ecrire: () => void) => {
      if (useAuthStore.getState().user?.id !== expectedUserId) return;
      ecrire();
    };

    fetchAllMatchesFromDb().then((matches) => {
      ecrireSiMemeCompte(() => useMatchStore.getState().replaceFromServer(matches));
    }).catch((err) => {
      console.warn('[SessionCollections] Failed to fetch matches:', err?.message);
      ecrireSiMemeCompte(() => useMatchStore.getState().setLoadError(
        err?.message || 'Chargement des matchs impossible',
      ));
    });

    fetchServerTournaments().then((res) => {
      if (res.ok) {
        ecrireSiMemeCompte(() => useTournamentStore.getState().replaceFromServer(res.tournaments));
      }
    }).catch((err) => {
      console.warn('[SessionCollections] Failed to fetch tournaments:', err?.message);
    });

    return () => {
      useMatchStore.getState().replaceFromServer([]);
      useTournamentStore.getState().replaceFromServer([]);
    };
  }, [isAuthenticated, userId]);

  // Polling de secours : seulement quand le socket est deconnecte. Le fetch
  // initial reste dans l'effet precedent : le rejouer ici a la reconnexion
  // doublait la resynchronisation socket (dirtySinceDisconnect).
  useEffect(() => {
    const wasConnected = wasSocketConnectedRef.current;
    wasSocketConnectedRef.current = isSocketConnected;
    if (!isAuthenticated || isSocketConnected) return;

    if (wasConnected) {
      fetchAllMatchesFromDb().then((matches) => {
        if (useAuthStore.getState().user?.id !== userId) return;
        useMatchStore.getState().replaceFromServer(matches);
      }).catch((err) => {
        console.warn('[SessionCollections] Failed to fetch matches:', err?.message);
      });

      fetchServerTournaments().then((res) => {
        if (res.ok && useAuthStore.getState().user?.id === userId) {
          useTournamentStore.getState().replaceFromServer(res.tournaments);
        }
      }).catch((err) => {
        console.warn('[SessionCollections] Failed to fetch tournaments:', err?.message);
      });
    }

    const unsubscribeMatches = subscribeToMatches(() => {
      fetchAllMatchesFromDb().then((matches) => {
        if (useAuthStore.getState().user?.id !== userId) return;
        useMatchStore.getState().replaceFromServer(matches);
      }).catch((err) => {
        console.warn('[SessionCollections] Failed to poll matches:', err?.message);
      });
    });

    const unsubscribeTournaments = subscribeToTournaments(() => {
      fetchServerTournaments().then((res) => {
        if (res.ok && useAuthStore.getState().user?.id === userId) {
          useTournamentStore.getState().replaceFromServer(res.tournaments);
        }
      }).catch((err) => {
        console.warn('[SessionCollections] Failed to poll tournaments:', err?.message);
      });
    });

    return () => {
      unsubscribeMatches.unsubscribe();
      unsubscribeTournaments.unsubscribe();
    };
  }, [isAuthenticated, isSocketConnected, userId]);

  return null;
};

export default SessionCollectionsBootstrap;
