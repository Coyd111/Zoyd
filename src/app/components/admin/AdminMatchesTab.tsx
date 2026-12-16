/**
 * AdminMatchesTab - liste des matchs dans le tableau de bord admin.
 *
 * Filtre les matchs par priorite (priorite, en direct, litiges, tous) et
 * expose les actions d'annulation et de resolution.
 *
 * INVARIANT : aucune action n'est declenchee ici : le composant appelle le
 * parent, qui passe par l'API et recharge ensuite la liste.
 * PIEGE : un match `awaiting_arbiter` est un match VIVANT qui n'a pas
 * d'arbitre. Il doit rester dans les files operationnelles, et son libelle
 * doit le dire : sans arbitre, le match ne peut pas avancer.
 * PIEGE : ne pas deduire l'etat d'un match du seul fait qu'il n'est pas
 * termine : un match dispute, en attente de confirmation ou en attente
 * d'arbitre sont trois etats differents.
 */
import React from 'react';
import { Filter } from 'lucide-react';
import { formatZC, getRelativeTime } from '../../../lib/utils';
import { StatusPill, MetaChip, statusToneMap, statusLabelFR } from './AdminTabShared';
import type { Match } from '../../../features/match/stores/matchStore';
import type { MatchFilter } from './AdminTabShared';
import { Button } from '../ui/Button';

type AdminMatchesTabProps = {
  filteredMatches: Match[];
  matchFilter: MatchFilter;
  onFilterChange: (filter: MatchFilter) => void;
  onNavigateToTab: (tab: string) => void;
};

const AdminMatchesTab: React.FC<AdminMatchesTabProps> = ({
  filteredMatches,
  matchFilter,
  onFilterChange,
  onNavigateToTab,
}) => (
  <div className="space-y-5">
    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
      <div>
        <h2 className="text-xl font-display font-black uppercase italic">Operations Match</h2>
        <p className="text-white/70 text-sm">
          Filtre les files pour voir rapidement ce qui attend une decision humaine.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {[
          { id: 'priority', label: 'Priorite' },
          { id: 'active', label: 'Actifs' },
          { id: 'closed', label: 'Clotures' },
          { id: 'all', label: 'Tous' },
        ].map((filter) => (
          <Button
                variant="secondary"
                size="sm"
                animate={false}
            key={filter.id}
            onClick={() => onFilterChange(filter.id as MatchFilter)}
            className={`px-3 sm:px-4 py-2 text-[10px] font-display font-black uppercase tracking-[0.15em] border transition-colors touch-target ${
              matchFilter === filter.id
                ? 'bg-white text-black border-white'
                : 'border-white/10 text-white/70 hover:text-white hover:border-white/20'
            }`}
          >
            <Filter className="w-3 h-3 inline mr-2" />
            {filter.label}
          </Button>
        ))}
      </div>
    </div>

    <div className="grid gap-3">
      {filteredMatches.map((match) => (
        <div key={match.id} className="p-5">
          <div className="flex flex-col xl:flex-row xl:items-start justify-between gap-5">
            <div className="space-y-3 min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <span
                  className={`w-2 h-2 rounded-full ${
                    match.status === 'in_progress'
                      ? 'bg-green-400 animate-pulse'
                      : match.status === 'disputed'
                        ? 'bg-red-400'
                        : 'bg-white/20'
                  }`}
                />
                <div className="font-display font-black text-lg uppercase italic">{match.id}</div>
                <StatusPill label={statusLabelFR[match.status] || match.status} tone={statusToneMap[match.status] || ''} />
              </div>
              <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-3 text-[10px] font-mono uppercase tracking-widest text-white/60">
                <MetaChip label="Format" value={match.format} />
                <MetaChip label="Map" value={match.rules.map} />
                <MetaChip label="Roster" value={`${match.players.length}/${match.maxPlayers}`} />
                <MetaChip label="Arbitre" value={match.arbiter ? match.arbiter.pseudo : 'Non assigné'} />
              </div>
              <div className="flex flex-wrap gap-4 text-[11px] text-white/70">
                <span>Prizepool {formatZC(match.prizePool)}</span>
                <span>Maj {getRelativeTime(match.updatedAt || match.createdAt)}</span>
                <span>{match.room?.name ? 'Room publiée' : 'Room non publiée'}</span>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:flex gap-3 xl:justify-end">
              {match.status === 'disputed' ? (
                <Button
                variant="danger"
                size="sm"
                animate={false}
                  onClick={() => onNavigateToTab('disputes')}
                  className="bg-red-500/10 border border-red-500/20 text-red-300 px-4 py-2 text-[10px] font-display font-black tracking-widest uppercase italic hover:bg-red-500/15 transition-colors"
                >
                  Traiter
                </Button>
              ) : null}
              {/* P3-1 (audit UI) : le bouton « Garder en vue » est supprime — il
                  appelait onNavigateToTab('matches') DEPUIS l'onglet matches :
                  le clic re-ecrivait le tab deja courant, effet observe NUL.
                  Un vrai « suivre ce match » supposerait un mecanisme de suivi
                  qui n'existe pas cote app : pas d'UI fantome. */}
            </div>
          </div>
        </div>
      ))}
    </div>
  </div>
);

export default AdminMatchesTab;
