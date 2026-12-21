/**
 * DashboardPage - tableau de bord du joueur (espace MJ).
 *
 * Regroupe les matchs actifs, les demandes d'ami, les gains, les notifications
 * et les raccourcis. Sert aussi de page d'accueil connectee.
 *
 * INVARIANT : le joueur courant se repere par `isMe`, pas par un userId :
 * le serveur retire userId du payload et livre isMe, calcule POUR chaque
 * destinataire.
 * INVARIANT : la liste des statuts actifs inclut `awaiting_arbiter` : ce
 * match est VIVANT (bloque faute d'arbitre) et doit apparaitre. La liste
 * ACTIVE_STATUSES du store matchStore, elle, ne l'inclut pas : c'est une
 * difference deliberee, ne pas la uniformiser sans decision metier.
 * PIEGE : un match `awaiting_confirmation` a un resultat soumis mais un pot
 * GELE. L'afficher comme gagne (et donc verse) serait un gain fictif.
 * PIEGE : ne jamais recalculer un gain localement : la cagnotte est calculee
 * par le serveur sur les fonds reellement bloques.
 */
import React, { useMemo } from 'react';
import { Link } from 'react-router';
import { useShallow } from 'zustand/react/shallow';
import { motion, useReducedMotion } from 'motion/react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Bell,
  CheckCircle2,
  Clock,
  MessageCircle,
  Plus,
  Swords,
  Trophy,
  UserPlus,
  Users,
  Wallet,
  XCircle,
  Zap,
} from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useWalletStore } from '../stores/walletStore';
import { useMatchStore } from '../../features/match/stores/matchStore';
import { useTournamentStore } from '../../features/tournament/stores/tournamentStore';
import { useChatStore } from '../stores/chatStore';
import { useNotificationStore } from '../stores/notificationStore';
import { useFriendsStore } from '../stores/friendsStore';
import { formatZC, getRelativeTime } from '../../lib/utils';
import { SEOHead } from '../components/SEOHead';
import { Skeleton } from '../components/ui/Skeleton';
import { ACTIVE_STATUSES } from '../../features/match/lib/matchStatus';
import { Button } from '../components/ui/Button';

const quickActions = [
  { label: 'MJ Hub', desc: 'Matchs compétitifs', icon: Swords, path: '/mj', color: 'text-zoyd-blue' },
  { label: 'Tournois', desc: 'Competitions', icon: Trophy, path: '/mj/tournois', color: 'text-zoyd-yellow' },
  // Arbitrage 2026-11-02 : la carte lance le mode OUVERT (salons, /br) ;
  // la ligue, evenement differe, reste dans la navigation laterale.
  { label: 'BR Salons', desc: 'Battle Royale', icon: Zap, path: '/br', color: 'text-zoyd-yellow' },
  { label: 'Classements', desc: 'Leaderboard', icon: BarChart3, path: '/classements', color: 'text-zoyd-blue' },
];

const statusLabel: Record<string, string> = {
  recruiting: 'Inscriptions',
  full: 'Complet',
  awaiting_arbiter: 'En attente d\'arbitre',
  check_in: 'Check-in',
  ready: 'Pret',
  in_progress: 'En cours',
};

const statusColor: Record<string, string> = {
  recruiting: 'text-green-400',
  full: 'text-zoyd-yellow',
  awaiting_arbiter: 'text-zoyd-yellow',
  check_in: 'text-zoyd-blue',
  ready: 'text-zoyd-yellow',
  in_progress: 'text-green-400',
};

const DashboardPage: React.FC = () => {
  const reduceMotion = useReducedMotion();
  const user = useAuthStore((s) => s.user);
  const totalBalance = useWalletStore((s) => s.getTotalBalance());
  // Les FONCTIONS sont APPELEES dans le selecteur.
  //
  // Returning the function itself returns a STABLE reference : with
  // `useSyncExternalStore` the comparison never changes, so the component
  // never re-renders on a value change. The message counter then stays at 0
  // until some other state changes — the player thinks nobody answered.
  // Meme pattern que `Sidebar.tsx`.
  const availableCash = useWalletStore((s) => s.getAvailableCash());
  const availableToSpend = useWalletStore((s) => s.getAvailableToSpend());
  // PIEGE : un joueur sans ZC ne peut PAS entrer dans un match paye.
  // Lui proposer « Créer un match » l envoie vers une impasse : le
  // serveur refuse le pass. La premiere action doit etre le depot.
  const sansZC = availableToSpend <= 0;
  const matches = useMatchStore((s) => s.matches);
  const tournaments = useTournamentStore((s) => s.tournaments);
  // Ces deux selecteurs APPELENT une fonction qui CONSTRUIT un tableau
  // (`getRecent` filtre puis slice, `getOnlineFriends` filtre) : ils
  // renvoyaient un NOUVEAU tableau a chaque lecture.
  //
  // `useSyncExternalStore` compare le snapshot precedent au nouveau par
  // reference : la reference changeant a chaque lecture, React estimait le
  // store modifie, re-rendait, relisait, rebouclait — « Maximum update
  // depth exceeded », et la page tombait sur son error boundary. Le
  // Dashboard etait donc INUTILISABLE pour le joueur.
  //
  // `useShallow` compare element par element : la reference n'est deeme
  // changee que si le CONTENU change. Meme correctif que
  // `MatchDetailPage` (abonnements aux donnees).
  const recentNotifications = useNotificationStore(
    useShallow((s) => s.getRecent(4).filter((n) => !n.dismissed)),
  );
  const unreadNotifCount = useNotificationStore((s) => s.getUnreadCount());
  const requests = useFriendsStore((s) => s.requests);
  const onlineFriends = useFriendsStore(useShallow((s) => s.getOnlineFriends()));

  const unreadMessages = useChatStore((s) => s.getUnreadTotal());

  const myActiveMatches = useMemo(
    () =>
      matches.filter(
        (m) =>
          m.players.some((p) => p.isMe) &&
          ACTIVE_STATUSES.includes(m.status)
      ),
    [matches]
  );

  const recentFinished = useMemo(() => {
    if (!user) return [];
    return matches
      .filter((m) => m.players.some((p) => p.isMe) && m.status === 'finished' && m.result)
      .sort((a, b) => new Date(b.finishedAt || b.updatedAt).getTime() - new Date(a.finishedAt || a.updatedAt).getTime())
      .slice(0, 3);
  }, [matches, user]);

  const upcomingTournaments = useMemo(
    () =>
      tournaments
        .filter((t) => ['recruiting', 'full'].includes(t.status))
        .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime())
        .slice(0, 3),
    [tournaments]
  );

  const pendingRequests = useMemo(
    () => requests.filter((r) => r.status === 'pending'),
    [requests]
  );

  const totalWins = useMemo(() => recentFinished.filter((m) => {
    const myPlayer = m.players.find((p) => p.isMe);
    return myPlayer && m.result?.winnerTeam === myPlayer.team;
  }).length, [recentFinished, user?.id]);


  if (!user) return (
    <div className="min-h-dvh bg-zoyd-black text-white font-ui scanline safe-top">
      <main className="max-w-[1600px] mx-auto px-5 md:px-8 pt-20 md:pt-28 pb-28 safe-bottom">
        <div className="space-y-6">
          <Skeleton className="h-28 w-full" />
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Skeleton className="h-24" /><Skeleton className="h-24" /><Skeleton className="h-24" />
          </div>
          <Skeleton className="h-64 w-full" />
        </div>
      </main>
    </div>
  );

  return (
    <div className="min-h-dvh bg-zoyd-black text-white font-ui scanline safe-top">
      <SEOHead title="Tableau de bord — ZOYD" description="Ton espace ZOYD — matchs, wallet, progression." path="/" noindex />

      <main className="max-w-[1600px] mx-auto px-5 md:px-8 pt-20 md:pt-28 pb-28 safe-bottom">
        {/* Hero greeting */}
        <motion.div
          initial={reduceMotion ? false : { opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
          className="mb-10 md:mb-14"
        >
          <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-zoyd-yellow mb-3">
            Tableau de bord
          </div>
          <h1 className="text-2xl sm:text-3xl md:text-5xl lg:text-6xl font-display font-black uppercase italic tracking-[-0.04em] leading-[0.9] mb-3">
            Bonjour,{' '}
            <span className="text-zoyd-yellow">{user.pseudo}</span>
          </h1>
          <p className="text-white/70 text-base md:text-lg max-w-2xl">
            {user.role === 'admin'
              ? 'Panel admin actif — tu as le contrôle total.'
              : 'Ton espace de competition. Matchs, récompenses et progression au même endroit.'}
          </p>
        </motion.div>

        {/* Stats row */}
        <motion.div
          initial={reduceMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.08, duration: 0.45 }}
          className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-10 md:mb-14"
        >
          <StatCard label="Wallet" value={formatZC(totalBalance)} accent />
          <StatCard label="Matchs actifs" value={String(myActiveMatches.length)} />
          <StatCard label="Victoires recentes" value={String(totalWins)} icon="win" />
          <StatCard label="Messages" value={String(unreadMessages)} />
        </motion.div>

        {/* Quick actions */}
        <div className="mb-10 md:mb-14">
          <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-white/70 mb-5">
            Accès rapide
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {quickActions.map((action, i) => (
              <motion.div
                key={action.path}
                initial={reduceMotion ? false : { opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.12 + i * 0.06, duration: 0.4 }}
              >
                <Link
                  to={action.path}
                  className="group block p-5 md:p-6 border border-white/5 bg-zoyd-surface/20 hover:border-white/10 hover:bg-zoyd-surface/40 transition-all"
                >
                  <action.icon className={`w-5 h-5 ${action.color} mb-4`} />
                  <div className="font-display font-black text-sm md:text-base uppercase italic tracking-tight text-white mb-1">
                    {action.label}
                  </div>
                  <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest">
                    {action.desc}
                  </div>
                  <div className="mt-4 flex items-center gap-1.5 text-[10px] font-display font-black uppercase tracking-[0.2em] text-white/60 group-hover:text-zoyd-yellow transition-colors">
                    Entrer <ArrowRight className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" />
                  </div>
                </Link>
              </motion.div>
            ))}
          </div>
        </div>

        {/* Two columns: Recent Activity + Upcoming Tournaments */}
        <div className="grid lg:grid-cols-5 gap-6 mb-10 md:mb-14">
          {/* Recent Activity — 3/5 */}
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3, duration: 0.45 }}
            className="lg:col-span-3"
          >
            <div className="flex items-center justify-between mb-5">
              <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-white/70">
                Activité récente
              </div>
              {recentFinished.length > 0 && (
                <Link
                  to="/classements"
                  className="text-[10px] font-mono uppercase tracking-[0.2em] text-zoyd-yellow hover:text-white transition-colors"
                >
                  Tout voir
                </Link>
              )}
            </div>
            {recentFinished.length === 0 ? (
              <div className="p-6 border border-white/5 bg-zoyd-surface/20 text-center">
                <Swords className="w-8 h-8 text-white/60 mx-auto mb-3" />
                <p className="text-white/70 text-sm">Aucun match terminé pour l&apos;instant.</p>
                <Link
                  to="/mj"
                  className="inline-flex items-center gap-2 mt-4 text-[10px] font-display font-black uppercase tracking-[0.2em] text-zoyd-yellow hover:text-white transition-colors touch-target"
                >
                  Jouer maintenant <ArrowRight className="w-3 h-3" />
                </Link>
              </div>
            ) : (
              <div className="space-y-3">
                {recentFinished.map((match) => {
                  const myPlayer = match.players.find((p) => p.isMe);
                  const won = myPlayer && match.result?.winnerTeam === myPlayer.team;
                  const scores = match.result?.scores;

                  return (
                    <Link
                      key={match.id}
                      to={`/mj/match/${match.id}`}
                      className="group flex items-center justify-between p-4 border border-white/5 bg-zoyd-surface/20 hover:border-white/10 transition-all"
                    >
                      <div className="flex items-center gap-4">
                        <div className={`w-10 h-10 flex items-center justify-center border ${
                          won ? 'border-green-500/30 bg-green-500/10' : 'border-red-500/30 bg-red-500/10'
                        }`}>
                          {won ? (
                            <CheckCircle2 className="w-5 h-5 text-green-400" />
                          ) : (
                            <XCircle className="w-5 h-5 text-red-400" />
                          )}
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className={`font-display font-black text-sm uppercase italic tracking-tight ${
                              won ? 'text-green-400' : 'text-red-400'
                            }`}>
                              {won ? 'Victoire' : 'Defaite'}
                            </span>
                            <span className="text-[10px] font-mono text-white/60">
                              {match.format} • {match.rules.mode}
                            </span>
                          </div>
                          <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest mt-1">
                            {scores ? `${scores.team0} - ${scores.team1}` : '—'} • {formatZC(match.entryFee)} • {getRelativeTime(match.finishedAt || match.updatedAt)}
                          </div>
                        </div>
                      </div>
                      <ArrowRight className="w-4 h-4 text-white/60 group-hover:text-white/70 transition-colors" />
                    </Link>
                  );
                })}
              </div>
            )}
          </motion.div>

          {/* Upcoming Tournaments — 2/5 */}
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.36, duration: 0.45 }}
            className="lg:col-span-2"
          >
            <div className="flex items-center justify-between mb-5">
              <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-white/70">
                Tournois à venir
              </div>
              <Link
                to="/mj/tournois"
                className="inline-flex items-center touch-target text-[10px] font-mono uppercase tracking-[0.2em] text-zoyd-yellow hover:text-white transition-colors"
              >
                Voir tout
              </Link>
            </div>
            {upcomingTournaments.length === 0 ? (
              <div className="p-6 border border-white/5 bg-zoyd-surface/20 text-center">
                <Trophy className="w-8 h-8 text-white/60 mx-auto mb-3" />
                <p className="text-white/70 text-sm">Pas de tournoi programmé.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {upcomingTournaments.map((t) => (
                  <Link
                    key={t.id}
                    to={`/mj/tournois/${t.id}`}
                    className="group block p-4 border border-white/5 bg-zoyd-surface/20 hover:border-white/10 transition-all"
                  >
                    <div className="flex items-start justify-between mb-2">
                      <div className="font-display font-black text-sm text-white uppercase italic tracking-tight truncate max-w-[70%]">
                        {t.name}
                      </div>
                      <span className={`text-[10px] font-mono uppercase tracking-widest ${statusColor[t.status] || 'text-white/70'}`}>
                        {statusLabel[t.status] || t.status}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-[10px] font-mono text-white/70">
                      <span className="flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {new Date(t.startsAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}
                      </span>
                      <span>{t.format}</span>
                      <span>{formatZC(t.entryFee)}</span>
                    </div>
                    <div className="mt-2 flex items-center justify-between">
                      <div className="text-[10px] font-mono text-white/60">
                        {t.entries.length}/{t.maxEntries} inscrits
                      </div>
                      <ArrowRight className="w-3 h-3 text-white/60 group-hover:text-zoyd-yellow transition-colors" />
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </motion.div>
        </div>

        {/* Notifications + Friends row */}
        <div className="grid lg:grid-cols-3 gap-6 mb-10 md:mb-14">
          {/* Notifications — 2/3 */}
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.36, duration: 0.45 }}
            className="lg:col-span-2"
          >
            <div className="flex items-center justify-between mb-5">
              <div className="flex items-center gap-2">
                <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-white/70">
                  Notifications
                </div>
                {unreadNotifCount > 0 && (
                  <span className="bg-zoyd-blue text-white text-[10px] px-1.5 py-0.5 font-mono font-bold">
                    {unreadNotifCount}
                  </span>
                )}
              </div>
            </div>
            {recentNotifications.length === 0 ? (
              <div className="p-6 border border-white/5 bg-zoyd-surface/20 text-center">
                <Bell className="w-8 h-8 text-white/60 mx-auto mb-3" />
                <p className="text-white/70 text-sm">Aucune notification.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {/* P13 C16 (audit-3) : `to={n.actionUrl || '#'}` rendait un lien
                    mort silencieux quand la notification n'a pas d'URL :
                    sans actionUrl, la carte est un simple div non cliquable
                    (meme rendu), avec actionUrl elle navigue. */}
                {recentNotifications.map((n) => {
                  const card = (
                    <>
                      <NotifIcon type={n.type} />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-0.5">
                          <span className="font-display font-black text-xs text-white uppercase italic tracking-tight truncate">
                            {n.title}
                          </span>
                          {!n.read && <span className="w-1.5 h-1.5 rounded-full bg-zoyd-blue shrink-0" />}
                        </div>
                        <div className="text-[10px] font-mono text-white/70 truncate">{n.message}</div>
                      </div>
                      <div className="text-[10px] font-mono text-white/60 whitespace-nowrap shrink-0">
                        {getRelativeTime(n.timestamp)}
                      </div>
                    </>
                  );
                  return n.actionUrl ? (
                    <Link
                      key={n.id}
                      to={n.actionUrl}
                      className={`group flex items-start gap-3 p-3 border bg-zoyd-surface/20 hover:border-white/10 transition-all ${
                        n.read ? 'border-white/5' : 'border-zoyd-blue/20'
                      }`}
                    >
                      {card}
                    </Link>
                  ) : (
                    <div
                      key={n.id}
                      className={`flex items-start gap-3 p-3 border bg-zoyd-surface/20 ${
                        n.read ? 'border-white/5' : 'border-zoyd-blue/20'
                      }`}
                    >
                      {card}
                    </div>
                  );
                })}
              </div>
            )}
          </motion.div>

          {/* Friends — 1/3 */}
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.42, duration: 0.45 }}
          >
            {/* Pending friend requests */}
            {pendingRequests.length > 0 && (
              <div className="mb-5">
                <div className="flex items-center gap-2 mb-3">
                  <UserPlus className="w-3.5 h-3.5 text-zoyd-yellow" />
                  <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-zoyd-yellow">
                    Demandes ({pendingRequests.length})
                  </div>
                </div>
                <div className="space-y-2">
                  {pendingRequests.slice(0, 2).map((req) => (
                    <div
                      key={req.id}
                      className="flex items-center justify-between p-3 border border-zoyd-yellow/10 bg-zoyd-surface/20"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 flex items-center justify-center font-display font-black text-[10px] text-white border border-white/10 shrink-0">
                          {req.senderPseudo.slice(0, 2).toUpperCase()}
                        </div>
                        <span className="text-xs text-white font-display font-black uppercase italic truncate">
                          {req.senderPseudo}
                        </span>
                      </div>
                      <div className="flex gap-1.5 shrink-0">
                        <Button
                variant="primary"
                size="sm"
                animate={false}
                          onClick={() => useFriendsStore.getState().acceptRequest(req.id)}
                          aria-label={`Accepter ${req.senderPseudo}`}
                          className="w-11 h-11 touch-target flex items-center justify-center border border-green-500/30 bg-green-500/10 hover:bg-green-500/20 transition-colors"
                        >
                          <CheckCircle2 className="w-5 h-5 text-green-400" />
                        </Button>
                        <Button
                variant="danger"
                size="sm"
                animate={false}
                          onClick={() => useFriendsStore.getState().declineRequest(req.id)}
                          aria-label={`Refuser ${req.senderPseudo}`}
                          className="w-11 h-11 touch-target flex items-center justify-center border border-red-500/30 bg-red-500/10 hover:bg-red-500/20 transition-colors"
                        >
                          <XCircle className="w-5 h-5 text-red-400" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Online friends */}
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Users className="w-3.5 h-3.5 text-white/70" />
                <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-white/70">
                  En ligne ({onlineFriends.length})
                </div>
              </div>
              <Link
                to="/chat"
                className="inline-flex items-center touch-target text-[10px] font-mono uppercase tracking-[0.2em] text-zoyd-yellow hover:text-white transition-colors"
              >
                Voir tout
              </Link>
            </div>
            {onlineFriends.length === 0 ? (
              <div className="p-4 border border-white/5 bg-zoyd-surface/20 text-center">
                <p className="text-white/70 text-xs">Aucun ami en ligne.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {onlineFriends.slice(0, 5).map((f) => (
                  <Link
                    key={f.id}
                    to={`/profil/${f.id}`}
                    className="flex items-center gap-2.5 p-2.5 border border-white/5 bg-zoyd-surface/20 hover:border-white/10 transition-all"
                  >
                    <div className="relative shrink-0">
                      <div className="w-8 h-8 flex items-center justify-center font-display font-black text-[10px] text-white border border-white/10">
                        {f.pseudo.slice(0, 2).toUpperCase()}
                      </div>
                      <div className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 bg-green-500 border-2 border-zoyd-black" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs text-white font-display font-black uppercase italic truncate">{f.pseudo}</div>
                      <div className="text-[10px] font-mono text-white/60 uppercase">
                        {f.status === 'in_match' ? 'En match' : f.status === 'in_lobby' ? 'Dans le lobby' : 'En ligne'}
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </motion.div>
        </div>

        {/* Wallet + Profile row */}
        <div className="grid md:grid-cols-2 gap-4 mb-10 md:mb-14">
          {/* Wallet card */}
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.42, duration: 0.45 }}
            className="p-6 md:p-8 border border-zoyd-yellow/10 bg-zoyd-surface/20"
          >
            <div className="flex items-center gap-3 mb-6">
              <Wallet className="w-5 h-5 text-zoyd-yellow" />
              <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-zoyd-yellow">Mon wallet</div>
            </div>
            <div className="text-2xl sm:text-3xl md:text-5xl font-display font-black text-zoyd-yellow italic mb-6">
              {formatZC(totalBalance)}
            </div>
            <div className="grid grid-cols-2 gap-4 mb-6">
              <div>
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">Cash</div>
                <div className="font-display font-black text-sm text-white italic">{formatZC(availableCash)}</div>
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">Disponible</div>
                <div className="font-display font-black text-sm text-white italic">{formatZC(availableToSpend)}</div>
              </div>
            </div>
            <div className="flex gap-3">
              <Link
                to="/wallet"
                className="flex-1 text-center bg-zoyd-yellow text-black py-3 font-display font-black text-[10px] uppercase tracking-[0.2em] italic hover:bg-white transition-colors"
              >
                Gérer
              </Link>
              <Link
                to="/wallet"
                className="flex-1 text-center border border-white/10 text-white/60 py-3 font-display font-black text-[10px] uppercase tracking-[0.2em] italic hover:text-white hover:border-white/20 transition-colors"
              >
                Historique
              </Link>
            </div>
          </motion.div>

          {/* Profile card */}
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.48, duration: 0.45 }}
            className="p-6 md:p-8 border border-white/5 bg-zoyd-surface/20"
          >
            <div className="flex items-center gap-4 mb-6">
              <div className="w-14 h-14 flex items-center justify-center font-display font-black text-xl text-white border border-white/10">
                {user.pseudo.slice(0, 2).toUpperCase()}
              </div>
              <div>
                <div className="font-display font-black text-lg text-white uppercase italic tracking-tight">{user.pseudo}</div>
                <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest">{user.role}</div>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4 mb-4">
              <div>
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">Niveau</div>
                <div className="font-display font-black text-sm text-white italic">{user.progression?.level || 'DÉBUTANT'}</div>
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">Elo</div>
                {/* P13 C16 (audit-3) : `??` et non `||` — un elo a 0 doit
                    s'afficher 0, pas le defaut 1000. */}
                <div className="font-display font-black text-sm text-zoyd-blue italic">{user.stats?.elo ?? 1000}</div>
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">Trust</div>
                {/* `??` et non `||` : un trustScore a 0 est une valeur reelle
                    (compte sanctionne), pas une absence. Avec `||` il
                    s'affichait 50. Le defaut 100 reste aligne sur le serveur. */}
                <div className="font-display font-black text-sm text-white italic">{user.trustScore ?? 100}</div>
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">Taux de victoire</div>
                <div className="font-display font-black text-sm text-white italic">{user.stats?.winRate || 0}%</div>
              </div>
            </div>
            {/* XP Progress bar */}
            <div className="mb-6">
              <div className="flex items-center justify-between mb-1.5">
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/60">Progression XP</div>
                <div className="text-[10px] font-mono text-white/70">
                  {user.progression?.xp || 0} / {user.progression?.nextLevelXp || 100}
                </div>
              </div>
              <div className="h-1.5 bg-white/5 overflow-hidden">
                <div
                  className="h-full bg-zoyd-yellow transition-all duration-500"
                  style={{
                    width: `${Math.min(100, ((user.progression?.xp || 0) / (user.progression?.nextLevelXp || 100)) * 100)}%`,
                  }}
                />
              </div>
            </div>
            <Link
              to="/profil"
              className="block text-center border border-white/10 text-white/60 py-3 font-display font-black text-[10px] uppercase tracking-[0.2em] italic hover:text-white hover:border-white/20 transition-colors"
            >
              Voir mon profil
            </Link>
          </motion.div>
        </div>

        {/* Active matches */}
        {myActiveMatches.length > 0 && (
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.54, duration: 0.45 }}
          >
            <div className="text-[10px] font-mono uppercase tracking-[0.28em] text-white/70 mb-5">
              Matchs actifs ({myActiveMatches.length})
            </div>
            <div className="space-y-3">
              {myActiveMatches.slice(0, 3).map((match) => (
                <Link
                  key={match.id}
                  to={`/mj/match/${match.id}`}
                  className="flex items-center justify-between p-4 border border-white/5 bg-zoyd-surface/20 hover:border-white/10 transition-all"
                >
                  <div className="flex items-center gap-4">
                    <div className={`w-2 h-2 rounded-full ${
                      match.status === 'in_progress' ? 'bg-green-500 animate-pulse' : 'bg-zoyd-yellow'
                    }`} />
                    <div>
                      <div className="font-display font-black text-sm text-white uppercase italic tracking-tight">
                        {match.format} — {match.rules.mode}
                      </div>
                      <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest">
                        {match.entryFee} ZC • {match.players.length}/{match.maxPlayers} joueurs
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="w-4 h-4 text-white/60" />
                </Link>
              ))}
            </div>
          </motion.div>
        )}

        {/* CTA bottom */}
        <motion.div
          initial={reduceMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.6, duration: 0.45 }}
          className="mt-10 md:mt-14 p-6 md:p-8 border border-white/5 bg-zoyd-surface/20 text-center"
        >
          <h2 className="text-lg md:text-2xl font-display font-black uppercase italic tracking-tight text-white mb-3">
            {sansZC ? 'Recharge pour jouer' : 'Prêt à jouer ?'}
          </h2>
          <p className="text-white/70 text-sm mb-6 max-w-lg mx-auto">
            {sansZC
              ? 'Un match se paie : le droit d’entrée est bloqué sur ton portefeuille. Recharge via Mobile Money, puis rejoins une arène.'
              : 'Crée un match instantané ou rejoins un tournoi en cours.'}
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            {sansZC ? (
              <Link
                to="/wallet"
                className="inline-flex items-center gap-2 bg-zoyd-yellow text-black px-6 py-3 font-display font-black text-[10px] uppercase tracking-[0.2em] italic hover:bg-white transition-colors"
              >
                <Wallet className="w-4 h-4" /> Recharger via Mobile Money
              </Link>
            ) : (
              <Link
                to="/mj/creer"
                className="inline-flex items-center gap-2 bg-zoyd-yellow text-black px-6 py-3 font-display font-black text-[10px] uppercase tracking-[0.2em] italic hover:bg-white transition-colors"
              >
                <Plus className="w-4 h-4" /> Créer un match
              </Link>
            )}
            <Link
              to="/chat"
              className="inline-flex items-center gap-2 border border-white/10 text-white/60 px-6 py-3 font-display font-black text-[10px] uppercase tracking-[0.2em] italic hover:text-white hover:border-white/20 transition-colors"
            >
              <MessageCircle className="w-4 h-4" /> Messages
              {unreadMessages > 0 && (
                <span className="bg-zoyd-blue text-white text-[10px] px-1.5 py-0.5 font-bold">{unreadMessages}</span>
              )}
            </Link>
          </div>
        </motion.div>
      </main>
    </div>
  );
};

const notifIconMap: Record<string, React.FC<{ className?: string }>> = {
  match_start: Swords,
  match_invite: UserPlus,
  tournament_reminder: Trophy,
  friend_request: UserPlus,
  friend_online: Users,
  result_ready: CheckCircle2,
  dispute_update: AlertTriangle,
  wallet_update: Wallet,
  system: Bell,
  arbitration_assigned: AlertTriangle,
  check_in_required: Clock,
};

const notifColorMap: Record<string, string> = {
  match_start: 'text-green-400 border-green-500/20 bg-green-500/10',
  match_invite: 'text-zoyd-blue border-zoyd-blue/20 bg-zoyd-blue/10',
  tournament_reminder: 'text-zoyd-yellow border-zoyd-yellow/20 bg-zoyd-yellow/10',
  friend_request: 'text-zoyd-yellow border-zoyd-yellow/20 bg-zoyd-yellow/10',
  friend_online: 'text-green-400 border-green-500/20 bg-green-500/10',
  result_ready: 'text-zoyd-blue border-zoyd-blue/20 bg-zoyd-blue/10',
  dispute_update: 'text-red-400 border-red-500/20 bg-red-500/10',
  wallet_update: 'text-zoyd-yellow border-zoyd-yellow/20 bg-zoyd-yellow/10',
  system: 'text-white/60 border-white/10 bg-white/5',
  arbitration_assigned: 'text-zoyd-blue border-zoyd-blue/20 bg-zoyd-blue/10',
  check_in_required: 'text-zoyd-yellow border-zoyd-yellow/20 bg-zoyd-yellow/10',
};

function NotifIcon({ type }: { type: string }) {
  const Icon = notifIconMap[type] || Bell;
  const colorClass = notifColorMap[type] || 'text-white/60 border-white/10 bg-white/5';
  return (
    <div className={`w-8 h-8 flex items-center justify-center border shrink-0 ${colorClass}`}>
      <Icon className="w-4 h-4" />
    </div>
  );
}

const StatCard = React.memo(function StatCard({ label, value, accent, icon }: { label: string; value: string; accent?: boolean; icon?: 'win' }) {
  return (
    <div className="p-4 md:p-5 border border-white/5 bg-zoyd-surface/20">
      <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-2">{label}</div>
      <div className={`font-display font-black text-xl md:text-2xl italic ${
        accent ? 'text-zoyd-yellow' : icon === 'win' ? 'text-green-400' : 'text-white'
      }`}>
        {value}
      </div>
    </div>
  );
});

export default DashboardPage;
