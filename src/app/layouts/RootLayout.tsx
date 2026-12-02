/**
 * RootLayout - coquille globale : ScrollToTop, Outlet, ToastContainer.
 *
 * INVARIANT : aucune dependance temps reel ou collections n'est importee ici.
 * SessionCollectionsBootstrap est paresseux et ne se monte qu'authentifie :
 * une page publique ne telecharge donc pas Socket.IO.
 * PIEGE : ToastContainer reste monte ici, seul point d'affichage des toasts.
 */
import React, { Suspense } from 'react';
import { Outlet, useLocation } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import ToastContainer from '../components/notifications/ToastContainer';
import { pageTransition, pageTransitionProps } from '../../lib/motion';
import { useAuthStore } from '../stores/authStore';

const SessionCollectionsBootstrap = React.lazy(
  () => import('../components/session/SessionCollectionsBootstrap'),
);

/** Scroll to top on route change */
const ScrollToTop: React.FC = () => {
  const { pathname } = useLocation();
  React.useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
};

const RootLayout: React.FC = () => {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const { pathname } = useLocation();

  return (
    <>
      <ScrollToTop />
      {isAuthenticated ? (
        <Suspense fallback={null}>
          <SessionCollectionsBootstrap />
        </Suspense>
      ) : null}
      {/* Transition des pages publiques (landing, auth, legales) — meme
          grammaire que AppLayout. Authentifie, AppLayout anime deja son
          contenu : pas de second wrapper ici. */}
      {!isAuthenticated ? (
        <AnimatePresence mode="wait">
          <motion.div key={pathname} {...pageTransitionProps} variants={pageTransition}>
            <Outlet />
          </motion.div>
        </AnimatePresence>
      ) : (
        <Outlet />
      )}
      <ToastContainer />
    </>
  );
};

export default RootLayout;
