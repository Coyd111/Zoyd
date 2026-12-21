/**
 * ProfilPage - profil du joueur connecte, avec resume de competition.
 *
 * Reutilise ProfileView pour l'affichage et ajoute le resume de competition
 * (buildCompetitiveSummary) ainsi que la deconnexion.
 *
 * INVARIANT : le resume doit venir de profileMetrics.ts, qui applique la
 * MEME resolution que ProfileView : `isMe` sur son propre profil, `pseudo`
 * sur le profil d'un tiers. Melanger les deux affiche le mauvais joueur.
 * PIEGE : un gain n'est affiche que si le pot est reellement verse
 * (isMatchPayoutSettled). Un resultat en attente de confirmation affiche
 * ' - ', pas un montant.
 * PIEGE : la deconnexion passe par useLogout, qui vide tous les stores de
 * session, pas par un simple logout() du store d'auth.
 */
import { useMemo } from 'react';
import { Link } from 'react-router';
import { useReducedMotion } from 'motion/react';
import { ChevronRight, LogOut } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useLogout } from '../hooks/useLogout';
import { useMatchStore } from '../../features/match/stores/matchStore';
import { useTournamentStore } from '../../features/tournament/stores/tournamentStore';
import { Button } from '../components/ui/Button';
import ProfileView from '../components/profile/ProfileView';
import { buildCompetitiveSummary } from '../../lib/profileMetrics';
import { SEOHead } from '../components/SEOHead';

const ProfilPage = () => {
  const user = useAuthStore((s) => s.user);
  const matches = useMatchStore((s) => s.matches);
  const tournaments = useTournamentStore((s) => s.tournaments);
  const prefersReducedMotion = useReducedMotion();
  // Passe par `useLogout`, PAS par `useAuthStore.logout()` : ce dernier ne
  // fait que vider l'etat local. Le cookie httpOnly restait donc valide
  // (un simple rechargement reconnectait) et les stores du compte precedent
  // restaient en memoire — visibles pour qui se connecte ensuite.
  const logout = useLogout();

  const summary = useMemo(
    () =>
      buildCompetitiveSummary({
        target: { isOwnProfile: true, pseudo: user?.pseudo ?? '' },
        overallTrustScore: user?.trustScore ?? 0,
        matches,
        tournaments,
        fallbackStats: user?.stats,
        dateJoined: user?.dateJoined,
      }),
    [matches, tournaments, user]
  );

  if (!user) {
    return (
      <div className="min-h-dvh bg-zoyd-black text-white flex items-center justify-center safe-top">
        <div className="text-center">
          <h2 className="text-xl font-display font-black uppercase mb-4">Profil non disponible</h2>
          <Link to="/auth/login">
            {/* PIEGE (redaction) : un bouton porte une ACTION, donc un
                VERBE. « Connexion » est le nom de la page ; « Se
                connecter » est ce que fait le bouton. */}
            <Button variant="primary">Se connecter</Button>
          </Link>
        </div>
      </div>
    );
  }


  return (
    <>
    <SEOHead title="Mon profil — ZOYD" description="Consulte et modifie ton profil ZOYD." path="/profil" noindex />
    <ProfileView
      userId={user.id}
      pseudo={user.pseudo}
      country={user.country}
      controllerType={user.controllerType}
      gameId={user.gameId}
      dateJoined={user.dateJoined}
      trustScore={user.trustScore}
      streamerMode={user.streamerMode}
      streamerPseudo={user.streamerPseudo}
      isOnline={user.isOnline}
      bio={user.bio}
      levelCODM={user.levelCODM}
      rankMJ={user.rankMJ}
      rankBR={user.rankBR}
      progression={user.progression}
      summary={summary}
      prefersReducedMotion={prefersReducedMotion ?? false}
      showProgression
      matchesLink={{ to: '/mj', label: 'Hub MJ' }}
      tournamentsLink={{ to: '/mj/tournois', label: 'Voir les tournois' }}
      trustDescription="Un bon Trust Score te permet d'acceder aux matchs High Rollers et de postuler comme Arbitre rémunéré sur ZOYD."
      headerActions={
        <div className="flex flex-col gap-3">
          <Link to="/parametres" className="inline-flex items-center gap-2 text-[10px] font-mono uppercase tracking-widest text-white/70 hover:text-white touch-target">
            Modifier le profil <ChevronRight className="w-3 h-3" aria-hidden="true" />
          </Link>
          <Button
                variant="secondary"
                size="sm"
                animate={false}
            onClick={() => logout()}
            className="inline-flex items-center gap-2 text-[10px] font-mono uppercase tracking-widest text-red-400 hover:text-red-400 touch-target"
          >
            <LogOut className="w-3 h-3" aria-hidden="true" />
            Se déconnecter
          </Button>
        </div>
      }
    />
    </>
  );
};

export default ProfilPage;
