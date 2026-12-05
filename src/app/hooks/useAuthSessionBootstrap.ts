/**
 * useAuthSessionBootstrap - revalide la session au chargement de l'application.
 *
 * Appelle GET /api/auth/me (le cookie httpOnly part tout seul), puis hydrate
 * le store d'authentification. La purge lourde est enregistree separement
 * par sessionResetRegistration, dans le runtime prive charge a la demande.
 *
 * INVARIANT : le cookie est la seule preuve de session. Aucun token n'est
 * lu ni ecrit en JavaScript, et expiresAt n'est qu'un MIROIR cote store.
 * PIEGE : la purge n'a lieu que sur un vrai 401. Un cold-start Render
 * (timeout 30 s) ou un 502 doivent proposer un reessai, pas ejecter le joueur
 * alors que son cookie est valide.
 * PIEGE : un 401 anonyme n'a aucune donnee metier a purger. Sur une session
 * deja utilisee, le module prive a deja enregistre la purge : elle reste
 * synchrone et n'attend jamais un import dynamique.
 */
import { useEffect, useRef } from 'react';
import { toast } from '../lib/toast';
import { fetchCurrentUserOptional } from '../lib/authApi';
import { purgeSessionStores } from '../lib/sessionPurge';
import { useAuthStore } from '../stores/authStore';

// Cookie-only : au chargement, la session est revalidée via GET /api/auth/me
// (le cookie httpOnly part automatiquement). Pas de token en JS.
export const useAuthSessionBootstrap = () => {
  const hydrateSession = useAuthStore((state) => state.hydrateSession);
  const setLoading = useAuthStore((state) => state.setLoading);
  const logout = useAuthStore((state) => state.logout);
  const bootstrappedRef = useRef(false);

  const logoutAndPurge = () => {
    purgeSessionStores();
    logout();
  };

  useEffect(() => {
    if (bootstrappedRef.current) return;
    bootstrappedRef.current = true;

    setLoading(true);
    fetchCurrentUserOptional()
      .then((payload) => {
        if (!payload?.user) {
          // Visiteur anonyme : etat normal, pas une erreur ni une purge.
          logout();
          return;
        }
        hydrateSession(payload.user, payload.expiresAt);
      })
      .catch((error) => {
        // Ne purge que sur une vraie absence de session : un cold-start Render
        // (timeout 30s) ou un 502 ne doivent pas éjecter l'utilisateur alors
        // que son cookie est valide. On propose un réessai.
        const status = (error as { status?: number })?.status;
        if (status === 401) {
          logoutAndPurge();
          return;
        }
        setLoading(false);
        toast.error('Connexion au serveur impossible. Vérifie ton réseau et réessaie.', {
          id: 'auth-bootstrap-retry',
          action: { label: 'Réessayer', onClick: () => window.location.reload() },
        });
      });
  }, [hydrateSession, logout, setLoading]);
};
