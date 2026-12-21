/**
 * ProfileView - affichage complet d'un profil (joueur ou equipe).
 *
 * Utilise par ProfilPage (son propre profil) et PublicProfilPage (profil
 * d'un tiers). Compose les resumes de competition, le score de confiance,
 * l'historique de matchs et les actions sociales.
 *
 * INVARIANT : la resolution du joueur dans un match suit deux regles :
 * `isMe` sur son PROPRE profil (calcule par le serveur pour le demandeur),
 * `pseudo` sur le profil public d'un tiers. Melanger les deux affiche le
 * mauvais joueur.
 * PIEGE : getWinnerPayout renvoie le TOTAL DE L'EQUIPE gagnante, pas la part
 * individuelle. L'afficher comme un gain personnel gonfle le profil d'un
 * facteur 2 en 2v2 et 5 en 5v5. Aucun mouvement d'argent n'est en jeu :
 * c'est une divergence d'affichage.
 * PIEGE : un gain n'est affiche que si le pot est reellement verse
 * (isMatchPayoutSettled). Un resultat en attente de confirmation affiche
 * ' - ', pas un montant.
 */
import React from 'react';
import { Link } from 'react-router';
import { motion } from 'motion/react';
import {
  Award,
  Calendar,
  ChevronRight,
  Flag,
  Gamepad2,
  Globe,
  Joystick,
  Monitor,
  ShieldCheck,
  Smartphone,
  Swords,
  Target,
  Trophy,
  Zap,
} from 'lucide-react';
import { Badge } from '../ui/Badge';
import { ProgressBar } from '../ui/ProgressBar';
import EmptyPanel from '../EmptyPanel';
import type { CompetitiveSummary } from '../../../lib/profileMetrics';
import { findTargetPlayerInMatch } from '../../../lib/profileMetrics';
import { isMatchPayoutSettled } from '../../../features/match/stores/matchStore';
import { useAuthStore } from '../../stores/authStore';
import { formatZC } from '../../../lib/utils';
import { getWinnerPayoutPerPlayer } from '../../../lib/matchPayout';
import Illustration from '../ui/Illustration';
import { urlIllustration } from '../../lib/illustrations';

const levelConfig: Record<string, { label: string; color: string; bg: string }> = {
  BEGINNER: { label: 'BEGINNER', color: 'text-white/70', bg: 'bg-white/5' },
  COMPETITOR: { label: 'COMPETITOR', color: 'text-zoyd-yellow', bg: 'bg-zoyd-yellow/10' },
  CHALLENGER: { label: 'CHALLENGER', color: 'text-zoyd-blue', bg: 'bg-zoyd-blue/10' },
  ELITE: { label: 'ELITE', color: 'text-purple-400', bg: 'bg-purple-400/10' },
  PRO: { label: 'PRO', color: 'text-red-400', bg: 'bg-red-400/10' },
};

const controllerIcons: Record<string, React.ReactNode> = {
  touch: <Smartphone className="w-4 h-4" />,
  controller: <Joystick className="w-4 h-4" />,
  emulator: <Monitor className="w-4 h-4" />,
  pc: <Gamepad2 className="w-4 h-4" />,
  other: <Globe className="w-4 h-4" />,
};

interface ProfileViewProps {
  userId: string;
  pseudo: string;
  country?: string;
  controllerType?: string;
  gameId?: string;
  dateJoined?: string;
  trustScore: number;
  streamerMode?: boolean;
  streamerPseudo?: string;
  isOnline?: boolean;
  bio?: string;
  levelCODM?: number;
  rankMJ?: string;
  rankBR?: string;
  progression?: { level: string; xp: number; nextLevelXp: number };
  summary: CompetitiveSummary;
  prefersReducedMotion: boolean;
  headerActions?: React.ReactNode;
  backLink?: React.ReactNode;
  showProgression?: boolean;
  matchesLink?: { to: string; label: string };
  tournamentsLink?: { to: string; label: string };
  emptyMatchesImage?: string;
  emptyTournamentsImage?: string;
  trustDescription?: string;
  codmTitle?: string;
}

const StatCard = React.memo(({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) => (
  <div className="hud-panel p-4 sm:p-5 bg-zoyd-surface/20 flex items-center gap-4">
    <div className="w-10 h-10 border border-white/10 flex items-center justify-center bg-black">{icon}</div>
    <div>
      <div className="text-[10px] font-mono font-black uppercase tracking-widest text-white/60 mb-1">{label}</div>
      <div className="text-xl font-display font-black text-white italic">{value}</div>
    </div>
  </div>
));

const TrustCell = React.memo(({ label, value, accent }: { label: string; value: string; accent: string }) => (
  <div className="border border-white/5 px-4 py-3 bg-black/30">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">{label}</div>
    <div className={`font-display font-black italic ${accent}`}>{value}</div>
  </div>
));

const InfoRow = React.memo(({ label, value }: { label: string; value: string }) => (
  <div className="border border-white/5 px-4 py-3 bg-black/30">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">{label}</div>
    <div className="font-display font-black italic text-white">{value}</div>
  </div>
));

export default function ProfileView({
  userId,
  pseudo,
  country,
  controllerType,
  gameId,
  dateJoined,
  trustScore,
  streamerMode,
  streamerPseudo,
  isOnline,
  bio,
  levelCODM,
  rankMJ,
  rankBR,
  progression,
  summary,
  prefersReducedMotion,
  headerActions,
  backLink,
  showProgression,
  matchesLink,
  tournamentsLink,
  emptyMatchesImage,
  emptyTournamentsImage,
  trustDescription,
  codmTitle,
}: ProfileViewProps) {
  const lvl = progression ? (levelConfig[progression.level] || levelConfig.BEGINNER) : null;
  const currentUserId = useAuthStore((s) => s.user?.id);
  // SCEAU D'INTÉGRITÉ (F10) : promesse faite au dernier écran du serment. Il
  // ne se lit QUE sur le profil de la session courante — le payload PUBLIC
  // d'un autre joueur ne transporte pas `covenant`
  // (sanitizePublicUserPayload le stripppe), donc le sceau d'autrui est
  // inaffichable par construction.
  const ownCovenant = useAuthStore(
    (s) => (s.user?.id === userId ? s.user?.covenant : undefined)
  );
  const progressPercent =
    progression && progression.nextLevelXp > 0
      ? Math.min(100, Math.round((progression.xp / progression.nextLevelXp) * 100))
      : 100;

  return (
    <div className="min-h-dvh bg-zoyd-black text-white font-ui scanline pb-24">
      <div className="fixed inset-0 tactical-grid opacity-10 pointer-events-none" />

      <header className="relative border-b border-white/5 bg-zoyd-black overflow-hidden">
        <div className="absolute inset-0 z-0">
          <Illustration
            nom="affiche-promo-cod"
            className="w-full h-full object-cover opacity-20 mix-blend-luminosity grayscale pointer-events-none"
          />
          <Illustration
            nom="portrait-ghost"
            className="absolute inset-0 w-full h-full object-cover opacity-10 mix-blend-overlay grayscale pointer-events-none"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-zoyd-black via-zoyd-black/80 to-transparent" />
          <div className="absolute inset-0 bg-gradient-to-t from-zoyd-black via-transparent to-transparent" />
        </div>
        <div className="relative z-10 max-w-[1500px] mx-auto px-4 sm:px-6 py-12">
          {backLink && <div className="flex items-center gap-3 mb-6">{backLink}</div>}

          <div className="flex flex-col lg:flex-row items-start lg:items-center gap-8">
            <div className="relative">
              <div className="w-20 h-20 sm:w-28 sm:h-28 border-2 border-white/10 bg-zoyd-surface flex items-center justify-center">
                <span className="text-3xl sm:text-5xl font-display font-black text-white/70 italic">
                  {pseudo.slice(0, 2).toUpperCase()}
                </span>
              </div>
              {isOnline ? (
                <div className="absolute -bottom-1 -right-1 w-6 h-6 bg-green-500 border-2 border-zoyd-black" />
              ) : null}
            </div>

            <div className="flex-1">
              <div className="flex flex-wrap items-center gap-3 mb-3">
                <h1 className="text-2xl sm:text-3xl md:text-4xl font-display font-black uppercase tracking-tighter italic">
                  {pseudo}
                </h1>
                {streamerMode && streamerPseudo ? (
                  <Badge variant="yellow">STREAMER: {streamerPseudo}</Badge>
                ) : streamerMode ? (
                  <Badge variant="yellow">Streamer mode</Badge>
                ) : null}
                <Badge variant={trustScore >= 80 ? 'success' : trustScore >= 50 ? 'default' : 'disabled'}>
                  FIABILITÉ {trustScore}
                </Badge>
                {ownCovenant?.acceptedAt ? (
                  <Badge variant="yellow">
                    SCEAU D'INTÉGRITÉ — SCELLÉ LE {new Date(ownCovenant.acceptedAt).toLocaleDateString('fr-FR')}
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-6 text-sm text-white/70 font-mono uppercase tracking-widest">
                {country ? (
                  <span className="flex items-center gap-2">
                    <Flag className="w-4 h-4" /> {country}
                  </span>
                ) : null}
                {controllerType ? (
                  <span className="flex items-center gap-2">
                    {controllerIcons[controllerType] || controllerIcons.other} {controllerType}
                  </span>
                ) : null}
                {gameId ? (
                  <span className="flex items-center gap-2">
                    <Gamepad2 className="w-4 h-4" /> {gameId.startsWith('ID') ? gameId : `ID CODM: ${gameId}`}
                  </span>
                ) : null}
                {dateJoined ? (
                  <span className="flex items-center gap-2">
                    <Calendar className="w-4 h-4" /> Membre depuis {new Date(dateJoined).toLocaleDateString('fr-FR')}
                  </span>
                ) : null}
              </div>

              {bio ? <p className="mt-5 max-w-3xl text-white/52">{bio}</p> : null}
            </div>

            {showProgression && lvl ? (
              <div className={`${lvl.bg} border border-white/5 p-4 min-w-[210px] w-full sm:w-auto`}>
                <div className={`text-[10px] font-mono font-black uppercase tracking-widest mb-2 ${lvl.color}`}>
                  {lvl.label}
                </div>
                <div className="text-3xl font-display font-black text-white italic">{progression!.xp}</div>
                {/* P1 C6 (audit-3) : pour un joueur PRO, `nextLevelXp` vaut
                    Infinity cote serveur (LEVEL_THRESHOLDS.PRO) — serialise
                    null en JSON. React rend alors un vide : on affiche
                    « MAX » dans ce cas. */}
                <div className="text-[10px] font-mono text-white/70 mt-1 mb-3">
                  {Number.isFinite(progression!.nextLevelXp)
                    ? `/ ${progression!.nextLevelXp} XP`
                    : '/ MAX'}
                </div>
                <ProgressBar
                  value={progressPercent}
                  barClassName={
                    progression!.level === 'PRO'
                      ? 'bg-red-400'
                      : progression!.level === 'ELITE'
                        ? 'bg-purple-400'
                        : progression!.level === 'CHALLENGER'
                          ? 'bg-zoyd-blue'
                          : 'bg-zoyd-yellow'
                  }
                />
              </div>
            ) : null}

            {headerActions ? (
              <div className="min-w-[210px] w-full sm:w-auto">{headerActions}</div>
            ) : null}
          </div>
        </div>
      </header>

      <motion.div
        initial={prefersReducedMotion ? false : { opacity: 0, y: 20 }}
        animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
        className="max-w-[1500px] mx-auto px-4 sm:px-6 py-12 grid grid-cols-1 xl:grid-cols-[0.9fr_1.1fr] gap-8 relative z-10"
      >
        <div className="space-y-6">
          <div className="space-y-4">
            <div>
              <h3 className="text-sm font-mono uppercase tracking-widest text-zoyd-blue mb-3">Carrière Joueur</h3>
              <div className="grid sm:grid-cols-2 gap-4">
                <StatCard icon={<Trophy className="w-5 h-5 text-zoyd-yellow" />} label="Récompense gagnée" value={formatZC(summary.stats.totalEarnings)} />
                <StatCard icon={<Swords className="w-5 h-5 text-zoyd-blue" />} label="Matchs joués" value={summary.stats.totalMatches.toString()} />
                <StatCard icon={<Target className="w-5 h-5 text-green-400" />} label="Taux de victoire" value={`${summary.stats.winRate}%`} />
                <StatCard icon={<Award className="w-5 h-5 text-purple-400" />} label="Tournois" value={`${summary.stats.tournamentsWon} / ${summary.stats.tournamentsPlayed}`} />
              </div>
            </div>

            <div className="pt-4 mt-2 border-t border-white/5">
              <h3 className="text-sm font-mono uppercase tracking-widest text-zoyd-yellow mb-3">Carrière Arbitre</h3>
              <div className="grid sm:grid-cols-2 gap-4">
                <StatCard icon={<ShieldCheck className="w-5 h-5 text-zoyd-yellow" />} label="Matchs arbitrés" value={summary.arbiterStats?.arbitratedMatches?.toString() || '0'} />
                <StatCard icon={<Trophy className="w-5 h-5 text-green-400" />} label="Commissions générées" value={formatZC(summary.arbiterStats?.totalCommissions || 0)} />
              </div>
            </div>
          </div>

          <div className="hud-panel p-6 bg-zoyd-surface/20">
            <div className="flex items-center gap-3 mb-5">
              <ShieldCheck className="w-5 h-5 text-zoyd-yellow" />
              <h2 className="text-lg font-display font-black uppercase italic">Score de Fiabilité (Trust Score)</h2>
            </div>
            <div className="grid sm:grid-cols-2 gap-4">
              <TrustCell label="Score global" value={`${summary.trust.overall}/100`} accent="text-zoyd-yellow" />
              <TrustCell label="Matchs terminés" value={summary.trust.completedMatches.toString()} accent="text-white" />
              <TrustCell label="Litiges" value={summary.trust.disputedMatches.toString()} accent="text-zoyd-blue" />
              <TrustCell label="Forfaits connus" value={summary.trust.forfeits.toString()} accent={summary.trust.forfeits > 0 ? 'text-red-300' : 'text-green-400'} />
            </div>
            {trustDescription ? (
              <p className="text-xs text-white/70 mt-4">{trustDescription}</p>
            ) : null}
          </div>

          <div className="hud-panel p-6 bg-zoyd-surface/20">
            <div className="flex items-center gap-3 mb-5">
              <Zap className="w-5 h-5 text-zoyd-blue" />
              <h2 className="text-lg font-display font-black uppercase italic">{codmTitle || 'Tes repères CODM'}</h2>
            </div>
            <div className="grid sm:grid-cols-2 gap-4">
              {levelCODM ? <InfoRow label="Niveau CODM" value={`${levelCODM}`} /> : null}
              {rankMJ ? <InfoRow label="Rank MJ" value={rankMJ} /> : null}
              {rankBR ? <InfoRow label="Rank BR" value={rankBR} /> : null}
              {country ? <InfoRow label="Pays" value={country} /> : null}
            </div>
          </div>
        </div>

        <div className="space-y-8">
          <section>
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-lg font-display font-black uppercase tracking-tighter italic">Matchs récents</h2>
              {matchesLink ? (
                <Link to={matchesLink.to} className="text-[10px] font-mono text-zoyd-blue uppercase tracking-widest flex items-center gap-1 hover:underline touch-target">
                  {matchesLink.label} <ChevronRight className="w-3 h-3" />
                </Link>
              ) : null}
            </div>

            {summary.recentMatches.length === 0 ? (
              <EmptyPanel
                icon={<Swords className="w-8 h-8 text-white/40" />}
                image={emptyMatchesImage || urlIllustration('operateur-lame')}
                title="Aucun match récent"
                body="Les matchs terminés apparaîtront ici, avec leur résultat et ce qu'ils ont rapporté."
              />
            ) : (
              <div className="space-y-3">
                {summary.recentMatches.map((match) => {
                  // MEME RESOLUTION QUE profileMetrics : `isMe` sur son propre
                  // profil, `pseudo` sur le profil public d'un tiers (la vue
                  // affichee n'est pas celle du demandeur, donc `isMe` y vaut
                  // false partout).
                  const player = findTargetPlayerInMatch(match, {
                    isOwnProfile: !!currentUserId && currentUserId === userId,
                    pseudo,
                  });
                  // Versement pas encore effectué : afficher « +X ZC » sur un
                  // match qui n'a pas encore payé serait un gain fictif.
                  const payoutSettled = isMatchPayoutSettled(match);
                  const isWin = payoutSettled && !!player && player.team === match.result?.winnerTeam;
                  return (
                    <div
                      key={match.id}
                      className="hud-panel p-4 bg-zoyd-surface/20 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-zoyd-surface/30 transition-colors"
                    >
                      <div className="flex items-center gap-4">
                        <div className={`w-2 h-2 ${isWin ? 'bg-green-500' : 'bg-white/20'}`} />
                        <div>
                          <div className="font-display font-black text-white text-sm uppercase italic">
                            {match.rules.map} <span className="text-white/70">///</span> {match.rules.mode}
                          </div>
                          <div className="text-[10px] font-mono text-white/60 uppercase tracking-wider">
                            {match.format} / {new Date(match.finishedAt || match.createdAt).toLocaleDateString('fr-FR')}
                          </div>
                        </div>
                      </div>
                      <div className="text-right">
                        <div className={`font-display font-black italic text-sm ${isWin ? 'text-zoyd-yellow' : 'text-white/75'}`}>
                          {isWin ? `+${formatZC(getWinnerPayoutPerPlayer(match))}` : payoutSettled ? formatZC(match.entryFee) : '—'}
                        </div>
                        <div className="text-[10px] font-mono text-white/70 uppercase">
                          {match.status === 'disputed'
                            ? 'LITIGE'
                            : match.status === 'awaiting_confirmation'
                              ? 'EN ATTENTE'
                              : match.status}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section>
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-lg font-display font-black uppercase tracking-tighter italic">Tournois récents</h2>
              {tournamentsLink ? (
                <Link to={tournamentsLink.to} className="text-[10px] font-mono text-zoyd-blue uppercase tracking-widest flex items-center gap-1 hover:underline touch-target">
                  {tournamentsLink.label} <ChevronRight className="w-3 h-3" />
                </Link>
              ) : null}
            </div>

            {summary.tournamentPlacements.length === 0 ? (
              <EmptyPanel
                icon={<Trophy className="w-8 h-8 text-white/40" />}
                image={emptyTournamentsImage || urlIllustration('duel-operateurs')}
                title="Aucun tournoi récent"
                body="Les participations et podiums apparaîtront ici dès que les tournois seront terminés."
              />
            ) : (
              <div className="space-y-3">
                {summary.tournamentPlacements.map((placement) => (
                  <div
                    key={`${placement.tournamentId}-${placement.placement}`}
                    className="hud-panel p-4 bg-zoyd-surface/20 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-zoyd-surface/30 transition-colors"
                  >
                    <div>
                      <div className="font-display font-black text-white text-sm uppercase italic">
                        {placement.name}
                      </div>
                      <div className="text-[10px] font-mono text-white/60 uppercase tracking-wider">
                        {placement.format} / {placement.finishedAt ? new Date(placement.finishedAt).toLocaleDateString('fr-FR') : 'Résultat validé'}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-display font-black text-zoyd-yellow italic text-sm">
                        Top {placement.placement}
                      </div>
                      <div className="text-[10px] font-mono text-white/70 uppercase">
                        {placement.payout > 0 ? formatZC(placement.payout) : 'Participation'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </motion.div>
    </div>
  );
}
