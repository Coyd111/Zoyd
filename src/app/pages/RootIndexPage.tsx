import React, { Suspense } from 'react';
import { useAuthStore } from '../stores/authStore';
import LandingPage from './LandingPage';

const AppLayout = React.lazy(() => import('../layouts/AppLayout'));
const DashboardPage = React.lazy(() => import('./DashboardPage'));

const RootIndexPage: React.FC = () => {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const isLoading = useAuthStore((s) => s.isLoading);

  if (isLoading) {
    return (
      <div className="min-h-dvh bg-zoyd-black flex items-center justify-center">
        <div className="w-8 h-8 border-2 border-white/20 border-t-zoyd-yellow rounded-full animate-spin" />
      </div>
    );
  }

  if (!isAuthenticated) return <LandingPage />;

  // Connecté : même chrome de navigation que le reste de l'app
  // (sinon le tableau de bord est une impasse sans sidebar ni bottom nav).
  return (
    <Suspense fallback={
      <div className="min-h-dvh bg-zoyd-black flex items-center justify-center">
        <div className="w-8 h-8 border-2 border-white/20 border-t-zoyd-yellow rounded-full animate-spin" />
      </div>
    }>
      <AppLayout>
        <DashboardPage />
      </AppLayout>
    </Suspense>
  );
};

export default RootIndexPage;
