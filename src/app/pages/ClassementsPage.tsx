/**
 * ClassementsPage - classements de la communaute (joueurs, gains, pays).
 *
 * Agrege les donnees des matchs, des tournois, du wallet et des amis pour
 * classer les joueurs, et affiche la position du joueur courant.
 *
 * INVARIANT : le classement est une AGREGATION COTE CLIENT, a partir de
 * donnees deja chargees dans les stores. Elle ne remplace pas la source
 * serveur (user.stats) : c'est une vue de.communaute.
 * PIEGE : la position du joueur courant se lit via `isMe`, pas via une
 * comparaison d'identifiant : les identifiants internes ne sont pas
 * exposes dans les projections diffusees.
 * PIEGE : un joueur sans activite ne doit pas etre classe. Filtrer sur
 * activityCount / totalMatches / totalEarnings, comme le fait deja le code.
 * EXCEPTION DOCUMENTEE (P13 C16, audit-3, corrigee ZD-03 le 2026-11-19) : le
 * joueur courant (isMe) est force inclus meme sans activite — il doit
 * toujours voir sa propre ligne. Mais cette ligne porte le marqueur « NC »
 * (non classe), jamais un rang numerote : l'en-tete dit deja « Pas encore
 * classé » et les deux affirmations ne doivent pas se contredire.
 * Ne pas retirer l'exception d'affichage, ne pas elargir aux autres joueurs
 * sans activite, et ne pas rendre de rang a un joueur inactif.
 * PIEGE : les graphes et cartesUsesocket pour la presence : hors ligne,
 * la page doit afficher un etat, pas une liste figee presentee comme
 * vivante.
 */
import React, { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { motion, useReducedMotion } from 'motion/react';
import { Trophy, TrendingUp, Users, Flag, Gamepad2, Crown, Medal, Target } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useFriendsStore } from '../stores/friendsStore';
import { useMatchStore } from '../../features/match/stores/matchStore';
import { useTournamentStore } from '../../features/tournament/stores/tournamentStore';
import { useSocketStore } from '../stores/socketStore';
import { getTrustColor } from '../stores/trustScoreStore';
import { Skeleton } from '../components/ui/Skeleton';
import BootstrapFailedPanel from '../components/BootstrapFailedPanel';
import {
  buildCommunityPlayers,
  buildControllerRankings,
  buildCountryRankings,
  buildTeamRankings,
} from '../../lib/communityInsights';
import { formatZC } from '../../lib/utils';
import { rankWithUnrankedLast } from '../lib/rankingOrder';
import { SEOHead } from '../components/SEOHead';
import { Button } from '../components/ui/Button';
import Illustration from '../components/ui/Illustration';

type RankingTab = 'elo' | 'earnings' | 'winrate' | 'activity' | 'teams' | 'country' | 'controller';

interface RankingRow {
  key: string;
  /** `null` : joueur courant sans activite, visible mais non classe. */
  rank: number | null;
  label: string;
  href?: string;
  countryCode: string;
  detail: string;
  value: number;
  rate: number;
  earnings: number;
  trust?: number;
  isMe?: boolean;
}

const tabs: { id: RankingTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'elo', label: 'TOP ELO', icon: Trophy },
  { id: 'earnings', label: 'TOP RÉCOMPENSES', icon: Trophy },
  { id: 'winrate', label: 'VICTOIRES', icon: Target },
  { id: 'activity', label: 'ACTIVITÉ', icon: TrendingUp },
  { id: 'teams', label: 'ÉQUIPES', icon: Users },
  { id: 'country', label: 'PAR PAYS', icon: Flag },
  { id: 'controller', label: 'PAR CONTRÔLE', icon: Gamepad2 },
];

const tabColumns: Record<
  RankingTab,
  { primary: string; detail: string; value: string; rate: string; trust: string }
> = {
  elo: { primary: 'JOUEUR', detail: 'GRADE', value: 'ELO', rate: 'WR%', trust: 'FIAB.' },
  earnings: { primary: 'JOUEUR', detail: 'SETUP', value: 'V', rate: 'WR%', trust: 'FIAB.' },
  winrate: { primary: 'JOUEUR', detail: 'SETUP', value: 'V', rate: 'WR%', trust: 'FIAB.' },
  activity: { primary: 'JOUEUR', detail: 'ACTIVITÉ', value: 'MATCHS', rate: 'WR%', trust: 'FIAB.' },
  teams: { primary: 'EQUIPE', detail: 'EFFECTIF', value: 'V', rate: 'WR%', trust: 'FIAB.' },
  country: { primary: 'ZONE', detail: 'VOLUME', value: 'V', rate: 'WR%', trust: 'FIAB.' },
  controller: { primary: 'SETUP', detail: 'VOLUME', value: 'V', rate: 'WR%', trust: 'FIAB.' },
};

const rankIcon = (rank: number | null) => {
  if (rank === null) {
    return (
      <span
        className="text-[10px] font-mono font-black text-white/60 w-5 text-center"
        title="Pas encore classé : aucune activité enregistrée"
      >
        NC
      </span>
    );
  }
  // ZD-14 : les trois premiers rangs sont des ICONES. Sans nom accessible,
  // un lecteur d'ecran annoncait une image muette a la place du rang.
  if (rank === 1) return <Crown role="img" aria-label="Rang 1" className="w-5 h-5 text-zoyd-yellow" />;
  if (rank === 2) return <Medal role="img" aria-label="Rang 2" className="w-5 h-5 text-white/60" />;
  if (rank === 3) return <Medal role="img" aria-label="Rang 3" className="w-5 h-5 text-orange-400" />;
  return <span className="text-sm font-display font-black text-white/70 w-5 text-center">{rank}</span>;
};

const sortWithRank = <T,>(items: T[], sorter: (left: T, right: T) => number) =>
  [...items].sort(sorter).map((item, index) => ({ item, rank: index + 1 }));

// M-06: Rankings computed client-side for now. Server-side pagination recommended
// when dataset exceeds ~1K players. Current approach works for community-scale.
const ClassementsPage: React.FC = () => {
  const user = useAuthStore((s) => s.user);
  const friends = useFriendsStore((s) => s.friends);
  const reports = useFriendsStore((s) => s.reports);
  const matches = useMatchStore((s) => s.matches);
  const tournaments = useTournamentStore((s) => s.tournaments);
  const bootstrapReady = useSocketStore((s) => s.bootstrapReady);
  // F2 : distinguer squelette (retries en cours) de panne definitive
  // (panneau explicite + Reessayer).
  const bootstrapFailed = useSocketStore((s) => s.bootstrapFailed);
  const retryBootstrap = () => { void useSocketStore.getState().bootstrapServerState(user); };
  const prefersReducedMotion = useReducedMotion();
  const [activeTab, setActiveTab] = useState<RankingTab>('elo');

  const players = useMemo(
    () =>
      buildCommunityPlayers({
        currentUser: user,
        friends,
        reports,
        matches,
        tournaments,
      }),
    [friends, matches, reports, tournaments, user]
  );

  const earningsRanking = useMemo(() => {
    return rankWithUnrankedLast(
      players,
      (player) => player.activityCount > 0 || player.totalEarnings > 0 || player.totalMatches > 0,
      (player) => player.isMe === true,
      (left, right) =>
        right.totalEarnings - left.totalEarnings ||
        right.wins - left.wins ||
        (right.trustScore ?? 0) - (left.trustScore ?? 0)
    ).map(({ item, rank }) => ({
      key: `${item.key}-earnings`,
      rank,
      label: item.pseudo,
      href: item.hasPublicProfile && item.primaryUserId ? `/profil/${item.primaryUserId}` : undefined,
      countryCode: item.countryCode,
      detail: item.controllerType || item.rankMJ || '--',
      value: item.wins,
      rate: item.winRate,
      earnings: item.totalEarnings,
      trust: item.trustScore,
      isMe: item.isMe,
    } satisfies RankingRow));
  }, [players]);

  const rowsByActiveTab = useMemo<RankingRow[]>(() => {
    // Le joueur courant reste visible meme sans activite, mais le helper le
    // place apres le classement avec `rank: null` (ZD-03) : « NC », jamais
    // un faux numero contredit par l'en-tete.
    const indexedPlayers = players.filter(
      (player) => player.activityCount > 0 || player.totalEarnings > 0 || player.totalMatches > 0 || player.isMe
    );
    const hasActivity = (player: (typeof players)[number]) =>
      player.activityCount > 0 || player.totalEarnings > 0 || player.totalMatches > 0;

    switch (activeTab) {
      case 'elo':
        return rankWithUnrankedLast(
          indexedPlayers,
          hasActivity,
          (player) => player.isMe === true,
          (left, right) =>
            right.elo - left.elo ||
            right.winRate - left.winRate ||
            right.totalMatches - left.totalMatches
        ).map(({ item, rank }) => ({
          key: `${item.key}-elo`,
          rank,
          label: item.pseudo,
          href: item.hasPublicProfile && item.primaryUserId ? `/profil/${item.primaryUserId}` : undefined,
          countryCode: item.countryCode,
          detail: item.rankMJ || 'Bronze',
          value: item.elo,
          rate: item.winRate,
          earnings: item.totalEarnings,
          trust: item.trustScore,
          isMe: item.isMe,
        } satisfies RankingRow));
      case 'earnings':
        return earningsRanking;
      case 'winrate':
        return rankWithUnrankedLast(
          indexedPlayers.filter((player) => player.totalMatches > 0),
          (player) => player.totalMatches > 0,
          (player) => player.isMe === true,
          (left, right) =>
            right.winRate - left.winRate || right.totalMatches - left.totalMatches || right.totalEarnings - left.totalEarnings
        ).map(({ item, rank }) => ({
          key: `${item.key}-winrate`,
          rank,
          label: item.pseudo,
          href: item.hasPublicProfile && item.primaryUserId ? `/profil/${item.primaryUserId}` : undefined,
          countryCode: item.countryCode,
          detail: item.controllerType || item.rankMJ || '--',
          value: item.wins,
          rate: item.winRate,
          earnings: item.totalEarnings,
          trust: item.trustScore,
          isMe: item.isMe,
        } satisfies RankingRow));
      case 'activity':
        return rankWithUnrankedLast(
          indexedPlayers.filter((player) => player.activityCount > 0),
          (player) => player.activityCount > 0,
          (player) => player.isMe === true,
          (left, right) =>
            right.activityCount - left.activityCount || right.totalMatches - left.totalMatches || right.totalEarnings - left.totalEarnings
        ).map(({ item, rank }) => ({
          key: `${item.key}-activity`,
          rank,
          label: item.pseudo,
          href: item.hasPublicProfile && item.primaryUserId ? `/profil/${item.primaryUserId}` : undefined,
          countryCode: item.countryCode,
          detail: `${item.activityCount} sessions`,
          value: item.totalMatches,
          rate: item.winRate,
          earnings: item.totalEarnings,
          trust: item.trustScore,
          isMe: item.isMe,
        } satisfies RankingRow));
      case 'teams': {
        const teamRankings = buildTeamRankings(players, tournaments);
        return sortWithRank(
          teamRankings,
          (left, right) => right.earnings - left.earnings || right.wins - left.wins || right.winRate - left.winRate
        ).map(({ item, rank }) => ({
          key: `${item.key}-teams`,
          rank,
          label: item.squadName,
          countryCode: item.countryCode,
          detail: `${item.members} joueurs`,
          value: item.wins,
          rate: item.winRate,
          earnings: item.earnings,
          trust: item.averageTrust,
        } satisfies RankingRow));
      }
      case 'country': {
        const countryRankings = buildCountryRankings(players);
        return sortWithRank(
          countryRankings,
          (left, right) => right.earnings - left.earnings || right.wins - left.wins || right.playersCount - left.playersCount
        ).map(({ item, rank }) => ({
          key: `${item.key}-country`,
          rank,
          label: item.country,
          countryCode: item.countryCode,
          detail: `${item.playersCount} joueurs`,
          value: item.wins,
          rate: item.winRate,
          earnings: item.earnings,
          trust: item.averageTrust,
        } satisfies RankingRow));
      }
      case 'controller': {
        const controllerRankings = buildControllerRankings(players);
        return sortWithRank(
          controllerRankings,
          (left, right) => right.earnings - left.earnings || right.wins - left.wins || right.playersCount - left.playersCount
        ).map(({ item, rank }) => ({
          key: `${item.key}-controller`,
          rank,
          label: item.controllerType,
          countryCode: '--',
          detail: `${item.playersCount} joueurs`,
          value: item.wins,
          rate: item.winRate,
          earnings: item.earnings,
          trust: item.averageTrust,
        } satisfies RankingRow));
      }
    }
  }, [activeTab, earningsRanking, players, tournaments]);

/**
 * Le sens des colonnes du classement.
 *
 * PIEGE : les en-tetes sont des ABREVIATIONS (« WR% », « FIAB. », « V »,
 * « SETUP ») : sans explication, le joueur ne sait pas ce qu il lit, et
 * « 71.4 % » sous « WR% » ne lui dit rien. Chaque colonne porte donc une
 * infobulle (attribut `title`) qui dit ce que la colonne mesure.
 */
const EXPLICATION_COLONNES: Record<string, string> = {
  RANG: 'Ta position dans ce classement',
  GRADE: 'Le grade CODM du joueur',
  JOUEUR: 'Le joueur',
  EQUIPE: 'L\u00e9quipe',
  PAYS: 'Le pays du joueur',
  ZONE: 'La zone g\u00e9ographique',
  RÉCOMPENSES: 'Ce que le joueur a gagné sur ZOYD',
  ELO: 'Le classement interne du joueur (1200 au d\u00e9part)',
  V: 'Nombre de victoires',
  'WR%': 'Taux de victoire',
  'FIAB.': 'Fiabilit\u00e9 du joueur (trust score)',
  MATCHS: 'Nombre de matchs jou\u00e9s',
  ACTIVIT\u00c9: 'Nombre de sessions vues',
  EFFECTIF: 'Nombre de joueurs dans l\u00e9quipe',
  VOLUME: 'Nombre de joueurs dans la zone',
  SETUP: '\u00c9quipement et rang du joueur',
  'TOP ELO': 'Classement par ELO',
  'TOP RÉCOMPENSES': 'Classement par récompenses',
};

  const entries = rowsByActiveTab;
  const activeColumns = tabColumns[activeTab];
  const myRank = useMemo(() => {
    return entries.find((entry) => entry.isMe)?.rank ?? null;
  }, [entries]);
  // Le rang se calcule sur les seules lignes CLASSEES : compter la ligne
  // « NC » du joueur courant dans le denominateur fausserait le Top %.
  const rankedCount = useMemo(() => entries.filter((entry) => entry.rank !== null).length, [entries]);
  const topPercent =
    myRank && rankedCount > 0
      ? Math.max(1, Math.round((myRank / rankedCount) * 100))
      : undefined;
  // PIEGE (ZD-03, audit production 2026-11-19) : un joueur sans aucune
  // activite figure bien dans la liste (il doit voir sa propre ligne), mais
  // son RANG ne veut rien dire : il n'est pas classe. L'ecran affichait
  // « #11 / Top 92 % » a un compte qui n'avait jamais joue, en contradiction
  // avec « Pas encore classé » juste au-dessus. Sa ligne porte desormais
  // « NC » et `rank: null` (voir rankingOrder.ts) : le mot et l'ecran disent
  // la meme chose.
  const monActivite = useMemo(() => {
    const moi = players.find((joueur) => joueur.isMe);
    if (!moi) return false;
    return moi.activityCount > 0 || moi.totalEarnings > 0 || moi.totalMatches > 0;
  }, [players]);

  return (
    <div className="min-h-dvh bg-zoyd-black text-white font-ui scanline pb-24">
      <SEOHead
        title="Classements — ZOYD"
        description="Leaderboard des meilleurs joueurs et arbitres sur ZOYD."
        path="/classements"
      />
      <div className="fixed inset-0 tactical-grid opacity-10 pointer-events-none" />

      <header className="relative border-b border-white/5 bg-zoyd-black pt-16">
        <div className="absolute inset-0 z-0">
          <Illustration
            nom="arme-bleue"
            className="w-full h-full object-cover opacity-20 mix-blend-luminosity grayscale pointer-events-none"
          />
          <Illustration
            nom="operatrice-studio"
            className="absolute inset-0 w-full h-full object-cover opacity-10 mix-blend-overlay grayscale pointer-events-none"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-zoyd-black via-zoyd-black/60 to-transparent" />
        </div>
        <div className="relative z-10 max-w-[1500px] mx-auto px-4 sm:px-6 md:px-8 pb-12">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 border border-zoyd-yellow flex items-center justify-center text-zoyd-yellow">
              <Trophy className="w-5 h-5" />
            </div>
            <span className="text-[10px] font-mono font-black tracking-[0.4em] text-zoyd-yellow uppercase italic">
              Classements joueurs
            </span>
          </div>
          <h1 className="text-4xl sm:text-5xl md:text-8xl font-display font-black uppercase tracking-tighter italic leading-[0.9]">
            Les
            <br />
            <span className="text-white/70 underline decoration-zoyd-yellow/50 underline-offset-8">
              meilleurs
            </span>
          </h1>
          <p className="mt-5 max-w-3xl text-sm text-white/70">
            Ces classements bougent avec les matchs et tournois déjà joués sur ZOYD. Un joueur
            qui n'a encore jamais joué n'y figure pas.
          </p>
          {user && !monActivite ? (
            <div className="mt-6 flex flex-wrap items-center gap-3 text-sm font-mono text-white/70 uppercase tracking-widest">
              <span className="text-zoyd-yellow">Pas encore classé</span>
              <span className="text-white/60">
                Joue un premier match pour entrer dans le classement.
              </span>
            </div>
          ) : null}
          {user && monActivite && myRank ? (
            <div className="mt-6 flex flex-wrap items-center gap-6 text-sm font-mono text-white/70 uppercase tracking-widest">
              <span>
                Ton rang: <span className="text-zoyd-yellow font-display font-black text-lg italic">#{myRank}</span>
              </span>
              {topPercent ? (
                <span>
                  Top <span className="text-white">{topPercent}%</span>
                </span>
              ) : null}
              <span>
                Zone: <span className="text-white">{user.country}</span>
              </span>
            </div>
          ) : null}
        </div>
      </header>

      <div className="max-w-[1500px] mx-auto px-4 sm:px-6 md:px-8 py-8 md:py-12 relative z-10">
        <div className="relative">
          <div className="pointer-events-none absolute left-0 top-0 bottom-0 w-6 bg-gradient-to-r from-zoyd-black to-transparent z-10" />
          <div className="pointer-events-none absolute right-0 top-0 bottom-0 w-6 bg-gradient-to-l from-zoyd-black to-transparent z-10" />
          <div role="tablist" aria-label="Types de classements" className="flex flex-nowrap gap-2 mb-12 border-b border-white/5 pb-4 overflow-x-auto scrollbar-hide">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <Button
                variant="ghost"
                size="sm"
                animate={false}
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex flex-none items-center gap-2 px-5 py-2.5 font-display font-black text-[10px] tracking-[0.15em] italic uppercase transition-all border whitespace-nowrap touch-target ${
                    isActive
                      ? 'bg-white text-black border-white'
                      : 'text-white/60 border-white/5 hover:border-white/20 hover:text-white/60'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {tab.label}
                </Button>
              );
            })}
          </div>
        </div>

        {!bootstrapReady && bootstrapFailed ? (
          <BootstrapFailedPanel onRetry={retryBootstrap} />
        ) : !bootstrapReady ? (
          <div className="space-y-2">
            {[1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-16 bg-white/5" />
            ))}
          </div>
        ) : entries.length === 0 ? (
          <div className="border border-white/5 bg-zoyd-surface/10 p-6 md:p-10 text-center">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center border border-white/10 text-white/70">
              <Users className="w-6 h-6" />
            </div>
            <h2 className="font-display font-black text-xl uppercase italic text-white mb-2">
              Aucun classement pour le moment
            </h2>
            <p className="text-sm text-white/70 max-w-xl mx-auto">
              Cette vue se remplira des que suffisamment de matchs, d&apos;équipes ou de joueurs auront été vus par ZOYD.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="hidden md:grid grid-cols-12 gap-4 px-4 py-2 text-[10px] font-mono font-black uppercase tracking-widest text-white/70 italic">
              <div className="col-span-1" title={EXPLICATION_COLONNES.RANG}>RANG</div>
              <div className="col-span-3" title={EXPLICATION_COLONNES[activeColumns.primary]}>
                {activeColumns.primary}
              </div>
              <div className="col-span-1 text-center" title={EXPLICATION_COLONNES.PAYS}>PAYS</div>
              <div className="col-span-2" title={EXPLICATION_COLONNES[activeColumns.detail]}>
                {activeColumns.detail}
              </div>
              <div className="col-span-1 text-right" title={EXPLICATION_COLONNES[activeColumns.value]}>
                {activeColumns.value}
              </div>
              <div className="col-span-1 text-right" title={EXPLICATION_COLONNES[activeColumns.rate]}>
                {activeColumns.rate}
              </div>
              <div className="col-span-2 text-right" title={EXPLICATION_COLONNES['RÉCOMPENSES']}>RÉCOMPENSES</div>
              <div className="col-span-1 text-right" title={EXPLICATION_COLONNES[activeColumns.trust]}>
                {activeColumns.trust}
              </div>
            </div>

            {entries.map((entry, index) => {
              const content = (
                <>
                  <div className="col-span-1 flex items-center">{rankIcon(entry.rank)}</div>
                  <div className="col-span-3 flex items-center gap-3">
                    <div className="w-8 h-8 border border-white/10 flex items-center justify-center font-display font-black text-white text-xs bg-black">
                      {entry.label.slice(0, 2).toUpperCase()}
                    </div>
                      <div>
                        <div className="font-display font-black text-white text-sm uppercase italic">{entry.label}</div>
                        {entry.isMe ? <div className="text-[10px] font-mono text-zoyd-yellow uppercase">TOI</div> : null}
                      </div>
                    </div>
                  <div className="col-span-1 text-center font-display font-black text-white/70 text-xs">{entry.countryCode}</div>
                  <div className="col-span-2 text-[10px] font-mono text-white/60 uppercase">{entry.detail}</div>
                  <div className="col-span-1 text-right font-display font-black text-white text-sm">{entry.value}</div>
                  <div className="col-span-1 text-right font-display font-black text-zoyd-blue text-sm">{entry.rate}%</div>
                  <div className="col-span-2 text-right font-display font-black text-zoyd-yellow text-sm italic">
                    {formatZC(entry.earnings)}
                  </div>
                  <div className="col-span-1 text-right">
                    <span
                      className={`text-[10px] font-mono font-black ${
                        // P13 C11 (audit-3) : la regle de couleur vient du store de
                        // confiance (getTrustColor) : les seuils locaux 90/70
                        // coloraient le meme joueur en blanc ici et "FIABLE" (jaune)
                        // au profil.
                        typeof entry.trust === 'number' ? getTrustColor(entry.trust) : 'text-white/70'
                      }`}
                    >
                      {typeof entry.trust === 'number' ? entry.trust : '--'}
                    </span>
                  </div>
                </>
              );

              // P3-2 (audit UI) : la ligne mobile etait un div statique — AUCUNE
              // navigation possible au doigt. Elle est desormais enrobee du
              // MEME Link conditionnel que la ligne desktop quand le joueur a
              // un profil public (entry.href).
              const mobileRow = (
                <>
                  <div className="shrink-0">{rankIcon(entry.rank)}</div>
                  <div className="w-8 h-8 border border-white/10 flex items-center justify-center font-display font-black text-white text-xs bg-black shrink-0">
                    {entry.label.slice(0, 2).toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-display font-black text-white text-sm uppercase italic truncate">{entry.label}</div>
                    {/* P13 C11 (audit-3) : la variante mobile n'affichait NI la
                        metrique de classement (ELO, victoires...) NI le taux de
                        victoire : des rangs sans ce qui les definit. La regle de
                        couleur du trust vient du store (meme source que desktop). */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] font-mono text-white/60">
                      <span>{entry.countryCode}</span>
                      <span>{entry.detail}</span>
                      <span className="text-white/80">{entry.value} {tabColumns[activeTab].value}</span>
                      <span>{entry.rate}%</span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-display font-black text-zoyd-yellow text-sm italic">{formatZC(entry.earnings)}</div>
                    {typeof entry.trust === 'number' && (
                      <div className={`text-[10px] font-mono font-black ${getTrustColor(entry.trust)}`}>
                        {entry.trust}
                      </div>
                    )}
                  </div>
                </>
              )

              return (
                <motion.div
                  key={entry.key}
                  initial={prefersReducedMotion ? false : { opacity: 0, y: 10 }}
                  animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
                  transition={prefersReducedMotion ? { duration: 0 } : { delay: Math.min(index * 0.04, 0.4) }}
                  className={`border transition-all ${
                    entry.isMe
                      ? 'border-zoyd-yellow/30 bg-zoyd-yellow/5'
                      : 'border-white/5 bg-zoyd-surface/10 hover:bg-zoyd-surface/20'
                  }`}
                >
                  {entry.href ? (
                    <>
                      <Link
                        to={entry.href}
                        className="md:hidden flex items-center gap-3 px-4 py-3"
                        aria-label={`Voir le profil de ${entry.label}`}
                      >
                        {mobileRow}
                      </Link>
                      <Link
                        to={entry.href}
                        className="hidden md:grid grid-cols-12 gap-4 px-4 py-4 items-center"
                      >
                        {content}
                      </Link>
                    </>
                  ) : (
                    <>
                      <div className="md:hidden flex items-center gap-3 px-4 py-3">{mobileRow}</div>
                      <div className="hidden md:grid grid-cols-12 gap-4 px-4 py-4 items-center">{content}</div>
                    </>
                  )}
                </motion.div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default ClassementsPage;
