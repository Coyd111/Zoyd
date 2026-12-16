/**
 * HubMJPage - hub multijoueur : liste des matchs, filtres, recherche.
 *
 * Point d'entree du mode 1v1 a 5v5 : filtres par format et statut, recherche
 * debouncee, compteurs de joueurs et d'arbitres manquants.
 *
 * INVARIANT : la liste vient du store matchStore, hydrate par le socket et
 * par le polling de RootLayout. Le hub ne fait pas sa propre requete.
 * PIEGE : `awaiting_confirmation` est exclu de la liste des matchs
 * rejointables : la cagnotte est gelee et le match n'est plus ouvert. En
 * revanche `awaiting_arbiter` reste un match VIVANT et doit rester
 * visible.
 * PIEGE : le nombre d'arbitres manquants se compte sur les matchs non
 * termines et sans arbitre : le compter sur toute la liste affichait un
 * chiffre faux. Un litige (`disputed`) attend un ADMIN, pas un arbitre :
 * il est exclu aussi (P3-10, audit UI).
 * PIEGE : la recherche est debouncee (useDebounce) : ne pas relancer une
 * requete a chaque frappe.
 */
import React, { useMemo, useState } from 'react';
import { Crosshair, Search, Activity, Swords, ShieldCheck, Radio, Zap, ChevronRight } from 'lucide-react';
import { MatchCard } from '../components/MatchCard';
import { AnimatedNumber } from '../../../app/components/ui/AnimatedNumber';
import { formatZC } from '../../../lib/utils';
import { Link } from 'react-router';
import FriendsWidget from '../../../app/components/social/FriendsWidget';
import { useMatchStore } from '../stores/matchStore';
import { useSocketStore } from '../../../app/stores/socketStore';
import { useAuthStore } from '../../../app/stores/authStore';
import { Skeleton } from '../../../app/components/ui/Skeleton';
import BootstrapFailedPanel from '../../../app/components/BootstrapFailedPanel';
import { useDebounce } from '../../../app/hooks/useDebounce';
import { SEOHead } from '../../../app/components/SEOHead';
import { Button } from '../../../app/components/ui/Button';
import Illustration from '../../../app/components/ui/Illustration';
import { EncartSaisonCodm } from '../../../app/components/ui/EncartSaisonCodm';

const MATCH_FORMATS = ['TOUS', '1VS1', '2VS2', '3VS3', '4VS4', '5VS5'] as const;
const STATUS_FILTERS = [
  { label: 'TOUS', value: 'all' },
  { label: 'OUVERTS', value: 'recruiting' },
  { label: 'PRÉSENCE', value: 'check_in' },
  { label: 'PRÊTS', value: 'ready' },
  { label: 'EN COURS', value: 'in_progress' },
] as const;

const HubMJPage: React.FC = () => {
  const filters = useMatchStore((s) => s.filters);
  const setFilters = useMatchStore((s) => s.setFilters);
  const getFilteredMatches = useMatchStore((s) => s.getFilteredMatches);
  // Souscrit au tableau : sans ça, le useMemo ci-dessous ne recalcule jamais
  // quand RootLayout hydrate le store après le 1er rendu (liste vide figée).
  const matches = useMatchStore((s) => s.matches);
  // Echec de lecture : etat, pas un log. La liste vide se lit sinon comme
  // « il n y a aucun match ».
  const loadError = useMatchStore((s) => s.loadError);
  const reloadMatches = useMatchStore((s) => s.reloadFromServer);
  const [isReloading, setIsReloading] = useState(false);
  const bootstrapReady = useSocketStore((s) => s.bootstrapReady);
  // F2 : echec definitif du bootstrap -> panneau explicite au lieu du
  // squelette eternel (voir BootstrapFailedPanel).
  const bootstrapFailed = useSocketStore((s) => s.bootstrapFailed);
  const retryBootstrap = () => { void useSocketStore.getState().bootstrapServerState(useAuthStore.getState().user); };
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedQuery = useDebounce(searchQuery, 300);
  const [needsArbiter, setNeedsArbiter] = useState(false);

  const filteredMatches = useMemo(() => {
    let baseMatches = getFilteredMatches();
    if (needsArbiter) {
      baseMatches = baseMatches.filter((match) => !match.arbiter && match.status !== 'finished' && match.status !== 'cancelled' && match.status !== 'forfeited' && match.status !== 'awaiting_confirmation' && match.status !== 'disputed');
    }
    return baseMatches.filter((match) => {
      const query = debouncedQuery.trim().toLowerCase();
      if (!query) return true;
      const rules = match.rules;
      return (
        (rules.map || '').toLowerCase().includes(query) ||
        (rules.mode || '').toLowerCase().includes(query) ||
        match.creatorPseudo.toLowerCase().includes(query)
      );
    });
  }, [getFilteredMatches, debouncedQuery, needsArbiter, matches]);

  // P0-3 : un match annulé/terminé/forfait n'est ni "actif" ni dans la
  // liste des matchs jouables du hub, et sa cagnotte ne monte pas le total.
  // Avant, la carte "MATCH ANNULÉ" comptait pour "MATCHS ACTIFS 1" et gonflait
  // la cagnotte — contradiction visible sur une plateforme vide.
  const CLOSED_STATUSES = new Set(['cancelled', 'finished', 'forfeited', 'archived']);
  const openMatches = useMemo(
    () => filteredMatches.filter((m) => !CLOSED_STATUSES.has(m.status)),
    [filteredMatches],
  );

  const metrics = useMemo(() => {
    const livePool = openMatches.reduce((sum, match) => sum + match.prizePool, 0);
    // P3-10 (audit UI) : un litige (`disputed`) attend un ADMIN (matchStatus.ts :
    // « l'admin tranche »), pas un arbitre : l'exclure ici, comme finished /
    // cancelled / forfeited / awaiting_confirmation, sinon le compteur surcompte.
    const arbitersNeeded = openMatches.filter((match) => !match.arbiter && match.status !== 'awaiting_confirmation' && match.status !== 'disputed').length;
    return {
      active: openMatches.length,
      livePool,
      arbitersNeeded,
    };
  }, [openMatches]);

  return (
    <div className="min-h-dvh bg-zoyd-black text-white scanline font-ui">
      <SEOHead
        title="Hub Multijoueur — ZOYD"
        description="Trouve ou crée un match wager sur ZOYD."
        path="/mj"
      />
      <div className="fixed inset-0 tactical-grid opacity-10 pointer-events-none" />

      <header className="relative border-b border-white/5 bg-zoyd-black pt-14 md:pt-16 overflow-hidden">
        <div className="absolute inset-0 z-0">
          <Illustration
            nom="operatrice-studio"
            className="w-full h-full object-cover opacity-20 mix-blend-luminosity grayscale pointer-events-none"
          />
          <Illustration
            nom="escouade-action"
            className="absolute inset-0 w-full h-full object-cover opacity-10 mix-blend-overlay grayscale pointer-events-none"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-zoyd-black via-zoyd-black/80 to-transparent" />
          <div className="absolute inset-0 bg-gradient-to-r from-zoyd-black via-transparent to-zoyd-black/50" />
        </div>
        <div className="relative z-10 max-w-[1600px] mx-auto px-4 sm:px-6 md:px-8 pb-10 md:pb-20 flex flex-col lg:flex-row justify-between items-start lg:items-end gap-8 md:gap-12">
          <div className="max-w-3xl">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 border border-zoyd-blue flex items-center justify-center text-zoyd-blue">
                <Swords className="w-5 h-5" />
              </div>
              <span className="text-[10px] font-mono font-black tracking-[0.4em] text-zoyd-blue uppercase">Mode multijoueur</span>
            </div>
            <h1 className="text-2xl sm:text-5xl md:text-8xl font-display font-black uppercase tracking-tighter italic leading-[0.9] mb-4">
              L'Arène <br /><span className="text-white/70 underline decoration-zoyd-blue/50 underline-offset-8">ZOYD</span>
            </h1>
            <p className="text-white/70 text-base md:text-xl font-light max-w-xl">
              Crée un wager, défie des adversaires de ton niveau, ou postule pour arbitrer les matchs en attente.
            </p>
            <EncartSaisonCodm className="mt-6 max-w-xl" />
          </div>

          <div className="hidden md:flex gap-10 border-l border-white/10 pl-10 py-4">
            <Metric label="Matchs Actifs" numeric={metrics.active} accent="text-white" />
            <Metric label="Cagnotte globale" numeric={metrics.livePool} format={(v) => `${formatZC(v)}`} accent="text-zoyd-yellow" />
            <Metric label="Arbitres Demandés" numeric={metrics.arbitersNeeded} accent="text-zoyd-blue" />
          </div>
        </div>
      </header>

      <main className="max-w-[1600px] mx-auto px-4 sm:px-6 md:px-8 py-8 md:py-16 relative z-10 grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-8">
        <div>
          {/* Echec de LECTURE : sans ce bandeau, une liste vide se lit
              comme « il n y a aucun match » et le joueur attend un match qui
              n arrivera jamais, sans savoir que la lecture a echoue. */}
          {loadError && (
            <div
              role="alert"
              className="mb-8 flex flex-col sm:flex-row sm:items-center gap-3 justify-between border border-red-500/40 bg-red-500/10 px-4 py-3"
            >
              <div>
                <p className="text-sm font-display font-black uppercase tracking-widest text-red-300">
                  Chargement impossible
                </p>
                <p className="text-xs text-white/60 mt-1">
                  La liste des matchs n&apos;a pas pu être chargée. Le service est peut-être indisponible.
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                animate={false}
                type="button"
                onClick={() => {
                  setIsReloading(true);
                  void reloadMatches(useAuthStore.getState().user?.id)
                    .catch(() => {})
                    .finally(() => setIsReloading(false));
                }}
                disabled={isReloading}
                className="touch-target shrink-0 border border-white/20 px-4 py-2 text-[10px] font-display font-black tracking-widest uppercase italic text-white hover:bg-white/10 disabled:opacity-50"
              >
                {isReloading ? 'Reessai…' : 'Reessayer'}
              </Button>
            </div>
          )}
          <div className="flex flex-col lg:flex-row gap-8 mb-12 items-start lg:items-center">
            {/* Filtres FORMAT en grille (wrap) : en rangée scrollable, les
                derniers chips (5VS5, STATUTS...) restaient invisibles sur
                mobile sans autre indication que le défilement. Le wrap les
                rend tous visibles en 2 lignes — aucun scroll caché. */}
            <div className="flex flex-wrap gap-2 w-full lg:flex-1" role="group" aria-label="Filtres de format et de statut">
              {MATCH_FORMATS.map((format) => (
                <Button
                variant="secondary"
                size="sm"
                animate={false}
                  key={format}
                  onClick={() => setFilters({ format: format === 'TOUS' ? 'all' : format })}
                  className={`px-4 py-3.5 touch-target text-[10px] font-display font-black tracking-widest uppercase italic transition-all border ${
                    (format === 'TOUS' && (!filters.format || filters.format === 'all')) || filters.format === format
                      ? 'bg-white text-black border-white'
                      : 'bg-black text-white/70 border-white/5 hover:border-white/20'
                  }`}
                >
                  {format}
                </Button>
              ))}
              <div className="w-px h-10 bg-white/5 mx-2" />
              {STATUS_FILTERS.map((status) => (
                <Button
                variant="secondary"
                size="sm"
                animate={false}
                  key={status.label}
                  onClick={() => setFilters({ status: status.value })}
className={`px-3 py-3.5 touch-target text-[10px] font-display font-black tracking-widest uppercase italic transition-all border flex items-center gap-2 ${
                    ((!filters.status || filters.status === 'all') && status.value === 'all') || filters.status === status.value
                      ? 'bg-zoyd-blue text-black border-zoyd-blue'
                      : 'bg-black text-white/70 border-white/5 hover:border-white/20'
                  }`}
                >
                  <Radio className="w-3 h-3" />
                  {status.label}
                </Button>
              ))}
              <div className="w-px h-10 bg-white/5 mx-2" />
              <Button
                variant="secondary"
                size="sm"
                animate={false}
                onClick={() => setNeedsArbiter(!needsArbiter)}
                aria-label={needsArbiter ? "Masquer les matchs sans arbitre" : "Afficher uniquement les matchs sans arbitre"}
                className={`px-3 py-3.5 touch-target text-[10px] font-display font-black tracking-widest uppercase italic transition-all border flex items-center gap-2 ${
                  needsArbiter
                    ? 'bg-zoyd-yellow text-black border-zoyd-yellow'
                    : 'bg-black text-white/70 border-white/5 hover:border-white/20'
                }`}
              >
                <ShieldCheck className="w-3 h-3" />
                SANS ARBITRE
              </Button>
              <Button
                variant="secondary"
                size="sm"
                animate={false}
                onClick={() => setFilters({ minTrustScore: filters.minTrustScore ? undefined : 50 })}
                className={`px-3 py-3.5 touch-target text-[10px] font-display font-black tracking-widest uppercase italic transition-all border flex items-center gap-2 ${
                  filters.minTrustScore
                    ? 'bg-zoyd-blue text-black border-zoyd-blue'
                    : 'bg-black text-white/70 border-white/5 hover:border-white/20'
                }`}
              >
                FIABILITÉ 50+
              </Button>
            </div>

            <div className="flex flex-col sm:flex-row gap-3 sm:gap-4 w-full lg:w-[420px]">
              <div className="relative w-full sm:flex-1 sm:min-w-0">
                <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-white/70" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Chercher une carte, un mode ou un joueur..."
                  aria-label="Rechercher un match par carte, mode ou joueur"
                  className="w-full bg-black border border-white/5 text-xs font-display font-bold uppercase tracking-widest py-4 pl-12 pr-4 focus:border-zoyd-blue transition-colors"
                />
              </div>
              <Link to="/mj/creer" className="bg-zoyd-yellow text-black px-4 sm:px-8 py-4 flex items-center justify-center gap-3 font-display font-black uppercase tracking-widest text-xs hover:bg-white transition-colors italic whitespace-nowrap touch-target w-full sm:w-auto">
                {/* PIEGE (audit UI) : pas d `aria-label` ici. Le nom
                    accessible doit CONTENIR le texte visible (WCAG 2.5.3) :
                    « Creer un nouveau wager » ne contient pas « Creer un
                    wager ». Le texte visible suffit, et il est plus clair. */}
                <Activity className="w-4 h-4" /> CRÉER UN WAGER
              </Link>
            </div>
          </div>

          {!bootstrapReady && bootstrapFailed ? (
            <BootstrapFailedPanel onRetry={retryBootstrap} />
          ) : !bootstrapReady ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
              {[1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-48 bg-white/5" />
              ))}
            </div>
          ) : openMatches.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
              {openMatches.map((match, index) => {
                const rules = match.rules;
                // P1 (audit UI) : la cascade qui projetait `awaiting_arbiter`,
                // `disputed` et `archived` sur 'finished' est supprimee — la
                // carte recoit le statut brut du domaine et MatchCard lit sa
                // table (MATCH_STATUS_COPY, matchStatus.ts). Un litige ne se
                // lit plus comme « Partie terminée ».
                return (
                <MatchCard
                  key={match.id}
                  enterDelay={Math.min(index * 0.04, 0.4)}
                  id={match.id}
                  map={rules.map || ''}
                  format={match.format}
                  pot={match.prizePool}
                  entryFee={match.entryFee}
                  createdAt={match.createdAt}
                  scheduledAt={match.scheduledAt}
                  gameMode={rules.mode || ''}
                  rules={{
                    weapons: rules.weaponRestrictions,
                    score: rules.scoreTarget,
                    bestOf: rules.bestOf,
                  }}
                  teams={{
                    team1: { slots: match.teamSize, filled: match.players.filter((player) => player.team === 0).length },
                    team2: { slots: match.teamSize, filled: match.players.filter((player) => player.team === 1).length },
                  }}
                  arbitre={!!match.arbiter}
                  status={match.status}
                  trustScoreMin={match.trustScoreMin}
                />
                );
              })}
            </div>
          ) : (
            <div className="py-20 md:py-40 flex flex-col items-center justify-center text-center border-y border-dashed border-white/10 group bg-zoyd-surface/20">
              <div className="w-16 h-16 border border-white/10 flex items-center justify-center mb-8 text-white/50 group-hover:border-zoyd-yellow transition-colors">
                <Crosshair className="w-8 h-8" />
              </div>
              <h3 className="text-xl sm:text-3xl font-display font-black text-white italic mb-4 uppercase tracking-tighter">L'arène est calme.</h3>
              <p className="text-white/70 max-w-md font-light mb-12">
                Sois le premier à imposer le respect. Lance un Wager et attends que tes adversaires relèvent le défi.
              </p>
              <div className="flex flex-wrap gap-4">
                <Link to="/mj/creer" className="hud-panel px-6 sm:px-12 py-4 sm:py-5 text-sm font-display font-black tracking-widest uppercase hover:bg-white hover:text-black transition-colors touch-target">
                  Lancer un Wager
                </Link>
                <Link to="/wallet" className="border border-white/10 px-6 sm:px-10 py-4 sm:py-5 text-sm font-display font-black tracking-widest uppercase hover:border-zoyd-yellow hover:text-zoyd-yellow transition-colors touch-target">
                  Recharger Wallet
                </Link>
              </div>
            </div>
          )}

          {/* D5 (hierarchie produit, arbitrage 2026-11-02) : le hub MJ reste
              le sujet de l'ecran, mais le second mode ouvert (BR salons)
              doit etre reachable d'ici. Bande SECOND statique : aucun store,
              aucune requete — ne peut pas interferer avec la liste
              socket/polling ci-dessus. La ligue n'y figure que comme chemin
              discret (EVENEMENT differe, invariant ModeSelectionPage). */}
          <div className="mt-10 md:mt-12 border border-white/8 bg-zoyd-surface/20 px-5 md:px-6 py-4 md:py-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3 md:gap-4">
              <Zap className="w-5 h-5 text-zoyd-yellow shrink-0 mt-0.5" />
              <div>
                <div className="flex items-center gap-3 mb-1 flex-wrap">
                  <span className="text-base sm:text-lg font-display font-black uppercase italic text-white">
                    Battle Royale
                  </span>
                  <span className="border border-zoyd-yellow/30 bg-zoyd-yellow/10 text-zoyd-yellow px-2 py-0.5 text-[10px] font-mono uppercase tracking-[0.22em]">
                    Salons ouverts
                  </span>
                </div>
                <div className="text-sm text-white/60">
                  Inscription directe dans les salons ouverts. Le pass est remboursable avant le lancement.
                </div>
              </div>
            </div>
            {/* Actions en colonne sur mobile : cote a cote, le bouton
                `whitespace-nowrap` se faisait rogner (« ENTRE ») par la
                rangée. Pleine largeur sur mobile, compacte sur desktop. */}
            <div className="flex flex-col items-stretch sm:items-end gap-3 sm:gap-2 w-full sm:w-auto shrink-0">
              <Link
                to="/br"
                className="inline-flex items-center justify-center gap-2 bg-zoyd-yellow text-black px-4 py-2.5 text-[10px] font-display font-black uppercase tracking-[0.24em] italic hover:bg-white transition-colors touch-target whitespace-nowrap w-full sm:w-auto"
              >
                Entrer en salons
                <ChevronRight className="w-4 h-4" />
              </Link>
              <Link
                to="/br-league"
                className="touch-target inline-flex items-center justify-center sm:justify-end text-[10px] font-mono uppercase tracking-[0.22em] text-white/50 hover:text-white transition-colors whitespace-nowrap py-1 text-center sm:text-right"
              >
                BR League — événement hebdo
              </Link>
            </div>
          </div>
        </div>

        <aside className="hidden lg:block">
          <div className="sticky top-24 space-y-6">
            <FriendsWidget />
          </div>
        </aside>
      </main>
    </div>
  );
};

const Metric = React.memo(({ label, numeric, format, accent }: { label: string; numeric: number; format?: (v: number) => string; accent: string }) => (
  <div className="flex flex-col">
    <span className="text-[10px] font-mono font-bold text-white/70 uppercase tracking-widest mb-3 italic">{label}</span>
    <div className="flex items-baseline gap-2">
      <span className={`text-4xl font-display font-black italic tabular-nums ${accent}`}>
        <AnimatedNumber value={numeric} format={format} />
      </span>
    </div>
  </div>
));

export default HubMJPage;
