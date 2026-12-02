/**
 * App.tsx - racine de l'application : providers, bootstrap public, routeur.
 *
 * Monte dans cet ordre : useServiceWorker, useAuthSessionBootstrap, puis
 * ErrorBoundary -> HelmetProvider -> MotionConfig -> RouterProvider.
 *
 * INVARIANT : les bootstraps chat et wallet ne sont PAS ici. Ils vivent dans
 * SessionCollectionsBootstrap (chunk prive), dont l'evaluation enregistre le
 * gestionnaire de purge AVANT que ces effets puissent ecrire. Un 401 pendant
 * le chargement de ce chunk ne doit donc pas laisser le solde ou les
 * messages du compte precedent visibles chez le nouveau compte.
 * INVARIANT : SEOHead ne fonctionne que sous HelmetProvider. Deplace-le, et
 * le titre, la canonique et les cartes Open Graph de chaque page disparaissent.
 * INVARIANT : MotionConfig reducedMotion="user" neutralise les animations JS ;
 * 26 composants sont animes par motion, la preference CSS ne les atteint pas.
 * PIEGE : le bootstrap ne purge la session que sur un vrai 401 ; un timeout
 * (serveur Render en veille) doit proposer un reessai, pas deconnecter.
 */
import { RouterProvider } from 'react-router/dom';
import { HelmetProvider } from 'react-helmet-async';
import { MotionConfig, useReducedMotion } from 'motion/react';
import { useEffect } from 'react';
import { router } from './routes';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useAuthSessionBootstrap } from './hooks/useAuthSessionBootstrap';
import { useServiceWorker } from './hooks/useServiceWorker';

/**
 * Publie la preference systeme resolue sur `<html>`, ce qui la rend
 * observable depuis le DOM : le test d'accessibilite verifie le comportement
 * constate plutot que la configuration declaree.
 */
function MotionPreferenceReporter() {
  const reduced = useReducedMotion();
  useEffect(() => {
    document.documentElement.dataset.reducedMotion = reduced ? 'true' : 'false';
  }, [reduced]);
  return null;
}

export default function App() {
  useServiceWorker();
  useAuthSessionBootstrap();
  // useChatSessionBootstrap et useWalletSessionBootstrap vivent dans
  // SessionCollectionsBootstrap (chunk prive), apres l'enregistrement du
  // gestionnaire de purge de session.
  return (
    <ErrorBoundary>
      <HelmetProvider>
        {/*
          `theme.css` neutralise deja les animations CSS sous
          `prefers-reduced-motion`. Mais 26 composants sont animes par
          `motion`, en JavaScript : cette preference ne les atteint pas, et
          Framer Motion ignore le reglage systeme par defaut. Sans ce
          `MotionConfig`, un joueur ayant desactive les animations dans son
          systeme voit quand meme tout bouger.
          `reducedMotion: 'user'` fait respecter la preference, en coupant les
          transformations et les degrades tout en conservant les transitions
          d'opacite — les changements d'etat restent percusibles.
        */}
        <MotionConfig reducedMotion="user">
          <MotionPreferenceReporter />
          <RouterProvider router={router} />
        </MotionConfig>
      </HelmetProvider>
    </ErrorBoundary>
  );
}