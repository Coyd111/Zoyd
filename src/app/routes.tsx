/**
 * routes.tsx - routeur du front : 35 entrees, statiques pour l'accueil et
 * la connexion, paresseuses pour tout le reste.
 *
 * createBrowserRouter. RootLayout est la racine, AppLayout enveloppe les
 * ecrans authentifies. Les pages legales sont hors AppLayout (pas de session
 * requise). Chaque branche protegee porte un errorElement.
 *
 * INVARIANT : `adminLoader` ne verifie RIEN : c'est un simple import() de
 * AdminDashboardPage. La redirection admin est faite par la prop
 * `requireAdmin` d'AppLayout, qui est de l'UX, PAS une securite. La seule
 * barriere reelle est serveur (requireAdmin / requireAdmin2fa sur /api/admin/*).
 * PIEGE : toute page ajoutee ici doit l'etre via un loader paresseux, sauf
 * s'il s'agit de l'accueil ou de la connexion.
 * PIEGE : deux routes de compatibilite redirigent les URLs accentuees vers
 * les URLs ASCII ; les supprimer casse les liens deja partages.
 */
import { createBrowserRouter, Navigate } from 'react-router';
import RootLayout from './layouts/RootLayout';
import AuthLayout from './layouts/AuthLayout';
import { RouteErrorBoundary } from './components/RouteErrorBoundary';
import { isStaleChunkError, chunkRetryKey, reloadWithFreshBuild } from '../lib/buildVersion';

// Seuls la landing et le login restent synchrones. Les autres pages
// publiques sont paresseuses : elles n'alourdissent pas ces deux entrees.
import LoginPage from './pages/auth/LoginPage';
import RootIndexPage from './pages/RootIndexPage';

// Lazy page loaders — retry sur chunk périmé (déploiement entre le
// chargement de la page et le premier rendu paresseux : le hash du chunk a
// changé, l'ancien `index.html` pointe dans le vide → 404 → RouteErrorBoundary).
//
// ANTI-RÉCURRENCE (corrige l'écran « UNE MISE À JOUR EST ARRIVÉE » dès le
// 2e déploiement) : l'ancien garde `zoyd_lazy_retry = 1` par SESSION
// bloquait tout retry après le premier déploiement. Désormais la clé est
// PAR (build, chunk) et le rechargement contourne le cache : chaque nouveau
// déploiement récupère un retry, sans boucler. En parallèle, versionWatcher
// (/version.json) recharge préventivement avant le clic fautif.
const lazyWithRetry = (loader: () => Promise<{ default: React.ComponentType }>) => async () => {
  try {
    const { default: Component } = await loader();
    return { Component };
  } catch (error) {
    if (isStaleChunkError(error)) {
      const key = chunkRetryKey(error);
      if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, '1');
        reloadWithFreshBuild();
        return { Component: (() => null) as React.ComponentType };
      }
    }
    throw error;
  }
};
const registerLoader = lazyWithRetry(() => import('./pages/auth/RegisterPage'));
const activateLoader = lazyWithRetry(() => import('./pages/auth/ActivatePage'));
const forgotLoader = lazyWithRetry(() => import('./pages/auth/ForgotPasswordPage'));
const notFoundLoader = lazyWithRetry(() => import('./pages/NotFoundPage'));
const conditionsLoader = lazyWithRetry(() => import('./pages/legal/ConditionsPage'));
const litigesLoader = lazyWithRetry(() => import('./pages/legal/LitigesPage'));
const antiFraudeLoader = lazyWithRetry(() => import('./pages/legal/AntiFraudePage'));
const confidentialiteLoader = lazyWithRetry(() => import('./pages/legal/ConfidentialitePage'));
const mentionsLoader = lazyWithRetry(() => import('./pages/legal/MentionsPage'));
const jeuResponsableLoader = lazyWithRetry(() => import('./pages/legal/JeuResponsablePage'));
const appLayoutLoader = lazyWithRetry(() => import('./layouts/AppLayout'));
const adminLayoutLoader = lazyWithRetry(async () => {
  const { default: AppLayoutComponent } = await import('./layouts/AppLayout');
  return { default: () => <AppLayoutComponent requireAdmin /> };
});
const modeLoader = lazyWithRetry(() => import('./pages/ModeSelectionPage'));
const hubLoader = lazyWithRetry(() => import('../features/match/pages/HubMJPage'));
const createMatchLoader = lazyWithRetry(() => import('../features/match/pages/CreateMatchPage'));
const createTournamentLoader = lazyWithRetry(() => import('../features/tournament/pages/CreateTournamentPage'));
const walletLoader = lazyWithRetry(() => import('./pages/WalletPage'));
const profilLoader = lazyWithRetry(() => import('./pages/ProfilPage'));
const classementsLoader = lazyWithRetry(() => import('./pages/ClassementsGateway'));
const chatLoader = lazyWithRetry(() => import('./pages/ChatPage'));
const parametresLoader = lazyWithRetry(() => import('./pages/ParametresPage'));
const earningsLoader = lazyWithRetry(() => import('./pages/EarningsDashboard'));
const matchDetailLoader = lazyWithRetry(() => import('../features/match/pages/MatchDetailPage'));
const tournoisLoader = lazyWithRetry(() => import('../features/tournament/pages/TournoisPage'));
const bracketLoader = lazyWithRetry(() => import('../features/tournament/pages/TournamentBracketPage'));
const leagueLoader = lazyWithRetry(() => import('../features/league/pages/LeaguePage'));
const leagueSeasonLoader = lazyWithRetry(() => import('../features/league/pages/LeagueSeasonPage'));
const brLoader = lazyWithRetry(() => import('../features/br/pages/BrPage'));
const brLobbyLoader = lazyWithRetry(() => import('../features/br/pages/BrLobbyDetailPage'));
const leaksLoader = lazyWithRetry(() => import('./pages/LeaksPage'));
const adminLoader = lazyWithRetry(() => import('./pages/AdminDashboardPage'));
const publicProfilLoader = lazyWithRetry(() => import('./pages/PublicProfilPage'));

// Pendant le tout premier import paresseux, React Router a besoin d'un
// fallback explicite : sans lui la racine reste vide et un warning est emis.
// Le statut texte rend aussi cette attente perceptible aux lecteurs d'ecran.
const RouteHydrationFallback: React.FC = () => (
  <main className="min-h-dvh bg-zoyd-black text-white flex items-center justify-center p-5 font-ui">
    <div role="status" aria-live="polite" aria-label="Chargement de la page" className="flex items-center gap-3 text-sm text-white/70">
      <span aria-hidden="true" className="w-5 h-5 border-2 border-white/20 border-t-zoyd-yellow rounded-full animate-spin motion-reduce:animate-none" />
      <span>Chargement de la page…</span>
    </div>
  </main>
);

export const router = createBrowserRouter([
  {
    path: '/',
    Component: RootLayout,
    errorElement: <RouteErrorBoundary />,
    hydrateFallbackElement: <RouteHydrationFallback />,
    children: [
      {
        index: true,
        Component: RootIndexPage,
      },
      {
        path: 'auth',
        Component: AuthLayout,
        children: [
          {
            path: 'login',
            Component: LoginPage,
          },
          {
            path: 'register',
            lazy: registerLoader,
          },
          {
            path: 'activate',
            lazy: activateLoader,
          },
          {
            path: 'forgot',
            lazy: forgotLoader,
          },
        ],
      },
      {
        path: 'mode',
        lazy: modeLoader,
      },
      // Pages légales publiques (pas de login requis)
      {
        path: 'conditions',
        lazy: conditionsLoader,
      },
      {
        path: 'reglement-litiges',
        lazy: litigesLoader,
      },
      {
        path: 'anti-fraude',
        lazy: antiFraudeLoader,
      },
      {
        path: 'confidentialite',
        lazy: confidentialiteLoader,
      },
      {
        path: 'mentions',
        lazy: mentionsLoader,
      },
      {
        path: 'jeu-responsable',
        lazy: jeuResponsableLoader,
      },
      {
        path: 'mj',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [
          {
            index: true,
            lazy: hubLoader,
          },
          {
            path: 'creer',
            lazy: createMatchLoader,
          },
          {
            path: 'match/:id',
            lazy: matchDetailLoader,
          },
          {
            path: 'tournois',
            lazy: tournoisLoader,
          },
          {
            path: 'tournois/creer',
            lazy: createTournamentLoader,
          },
          // Compat : anciennes URLs accentuées partagées avant le renommage.
          {
            path: 'créer',
            element: <Navigate to="/mj/creer" replace />,
          },
          {
            path: 'tournois/créer',
            element: <Navigate to="/mj/tournois/creer" replace />,
          },
          {
            path: 'tournois/:id',
            lazy: bracketLoader,
          },
        ],
      },
      // Other top-level routes
      {
        path: 'wallet',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [
          {
            index: true,
            lazy: walletLoader,
          },
        ],
      },
      {
        path: 'earnings',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [{ index: true, lazy: earningsLoader }],
      },
      {
        // ClassementsGateway arbitre : anonyme -> PublicClassementsPage
        // (endpoints publics sans AppLayout), authentifie -> ClassementsPage
        // dans AppLayout. Un seul chemin URL, deux lecteurs.
        path: 'classements',
        lazy: classementsLoader,
      },
      {
        path: 'chat',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [{ index: true, lazy: chatLoader }],
      },
      {
        path: 'profil',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [
          { index: true, lazy: profilLoader },
          { path: ':id', lazy: publicProfilLoader },
        ],
      },
      {
        path: 'parametres',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [{ index: true, lazy: parametresLoader }],
      },
      {
        path: 'br-league',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [
          { index: true, lazy: leagueLoader },
          { path: ':seasonId', lazy: leagueSeasonLoader },
        ],
      },
      {
        // Battle Royale : salon unique, un seul match. Distinct de br-league
        // (5 jours, top 40) et de mj (1v1-5v5).
        path: 'br',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [
          { index: true, lazy: brLoader },
          { path: ':lobbyId', lazy: brLobbyLoader },
        ],
      },
      {
        path: 'infos',
        lazy: appLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [{ index: true, lazy: leaksLoader }],
      },
      {
        path: 'admin',
        lazy: adminLayoutLoader,
        errorElement: <RouteErrorBoundary />,
        children: [{ index: true, lazy: adminLoader }],
      },
      {
        path: '*',
        lazy: notFoundLoader,
      },
    ],
  },
]);
