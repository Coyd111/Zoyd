/**
 * MatchResults - resultat d'un match : score, preuves, repartition.
 *
 * Affiche le score, l'equipe gagnante, les preuves et l'etat du versement.
 *
 * INVARIANT : un resultat n'est comptabilise comme gagne que si
 * payoutDistributed est vrai. La valeur `'pending'` (fenetre de
 * confirmation ouverte) et `false` (reglement echoue) ne sont PAS des
 * gains : afficher un montant la-dessus, c'est annoncer de l'argent qui
 * n'est pas arrive.
 * PIEGE : `getWinnerPayout` renvoie le TOTAL de l'equipe gagnante. Ne pas
 * le presenter comme la part d'un joueur.
 * PIEGE : les preuves peuvent etre absentes (resultat sans capture) :
 * l'interface doit le dire plutot que d'afficher un bloc vide.
 */
import React from 'react';
import { isMatchPayoutSettled, type Match } from '../stores/matchStore';
import { formatTeamScore } from '../matchDisplay';

const RuleRow = ({ label, value }: { label: string; value: string }) => (
  <div className="border border-white/5 px-4 py-3 bg-black/30">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">{label}</div>
    <div className="font-display font-black text-white italic">{value}</div>
  </div>
);

const EvidencePanel = ({ title, items }: { title: string; items: string[] }) => (
  <div className="border border-white/5 bg-black/30 px-4 py-3">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-2">{title}</div>
    {items.length > 0 ? (
      <div className="space-y-2">
        {items.map((item, index) => (
          <div key={`${title}-${index}`} className="text-xs text-white/70 break-all">
            {item}
          </div>
        ))}
      </div>
    ) : (
      <div className="text-xs text-white/60">Aucune piece jointe.</div>
    )}
  </div>
);

interface MatchResultsProps {
  match: Match;
  forfeitLabel: string | null;
}

export const MatchResults: React.FC<MatchResultsProps> = ({ match, forfeitLabel }) => {
  if (!match.result) return null;

  const resultProofSummary = match.result.proofs;
  // Tant que les deux équipes n'ont pas confirmé, le score existe mais la
  // cagnotte est gelée : ne pas annoncer des gains « distribués ».
  const payoutSettled = isMatchPayoutSettled(match);

  return (
    <div className="p-6">
      <div className="flex items-center justify-between gap-4 mb-4">
        <h2 className="text-lg font-display font-black uppercase italic">Score confirmé</h2>
        <div
          className={`text-[10px] font-mono uppercase tracking-widest border px-3 py-1 ${
            payoutSettled
              ? 'text-green-400 border-green-400/20'
              : 'text-zoyd-yellow border-zoyd-yellow/30 bg-zoyd-yellow/5'
          }`}
        >
          {payoutSettled ? 'Récompenses distribuées' : 'Versement en attente'}
        </div>
      </div>
      <div className="grid md:grid-cols-3 gap-4">
        <RuleRow label="Vainqueur" value={match.result.winnerTeam === 0 ? 'Squad Alpha' : 'Squad Bravo'} />
        <RuleRow label="Score Alpha" value={formatTeamScore(match.result.scores.team0)} />
        <RuleRow label="Score Bravo" value={formatTeamScore(match.result.scores.team1)} />
      </div>
      {forfeitLabel ? (
        <div className="mt-4 border border-zoyd-yellow/20 bg-zoyd-yellow/5 px-4 py-3 text-sm text-white/70">
          {forfeitLabel}. {payoutSettled ? 'La récompense a été distribuée automatiquement.' : 'La récompense sera distribuée une fois le résultat confirmé.'}
        </div>
      ) : null}
      {resultProofSummary ? (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <EvidencePanel title="Tableau des scores" items={resultProofSummary.scoreboard} />
          <EvidencePanel title="Ecran final" items={resultProofSummary.finalResult} />
          <EvidencePanel title="Salle" items={resultProofSummary.roomCapture} />
          <EvidencePanel title="Autres preuves" items={resultProofSummary.extraEvidence} />
        </div>
      ) : null}
      {/* F13 : le "hash de preuve" n'etait pas un condense mais une
          concatenation des URL de captures en clair (S4) : il ne sort plus
          du serveur et n'est plus affiche a l'ecran. */}
    </div>
  );
};
