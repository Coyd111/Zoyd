/**
 * MatchActions - barre d'actions contextuelle d'un match.
 *
 * Regroupe les actions possibles selon le role et l'etat : rejoindre,
 * check-in, s'arbitrer, publier la salle, soumettre le resultat, confirmer,
 * contester, ouvrir un litige.
 *
 * INVARIANT : chaque action visible depend du role ET du statut du match.
 * Une action proposee hors de son contexte echoue cote serveur : mieux vaut
 * la cacher.
 * INVARIANT : les actions passent par l'API (matchApi.ts). L'etat local ne
 * remplace pas la reponse serveur.
 * PIEGE : le resultat soumis ouvre une FENETRE DE CONFIRMATION pendant
 * laquelle la cagnotte est gelee. L'interface doit dire ' en attente de
 * confirmation ' et non ' gagne '.
 * PIEGE : `waitingPlayers.some(p => p.isMe)` identifie le joueur courant
 * par le drapeau calcule pour lui : ne pas remplacer par une comparaison
 * d'identifiant.
 * PIEGE : la soumission d'un resultat et l'ouverture d'un litige sont
 * exclusives. Verifier l'etat avant d'afficher les deux.
 */
import React from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { Link } from 'react-router';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  Flame,
  Gavel,
  Hourglass,
  PlusCircle,
  Share,
  ShieldAlert,
  Trophy,
} from 'lucide-react';
import { formatZC } from '../../../lib/utils';
import { toast } from '../../../app/lib/toast';
import type { Match, MatchPlayer, DisputeCategory, Dispute } from '../stores/matchStore';
import type { User } from '../../../app/stores/authStore';
import { getArbiterFee } from '../../../lib/matchPayout';
import { Button } from '../../../app/components/ui/Button';

const RuleRow = ({ label, value }: { label: string; value: string }) => (
  <div className="border border-white/5 px-4 py-3 bg-black/30">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-1">{label}</div>
    <div className="font-display font-black text-white italic">{value}</div>
  </div>
);

const disputeCategoryLabels: Record<DisputeCategory, string> = {
  result: 'Score contesté',
  room_issue: 'Problème de salle',
  no_show: 'Absence / retard',
  conduct: 'Comportement',
  other: 'Autre',
};

const teamLabels: Record<MatchPlayer['team'], string> = { 0: 'Squad Alpha', 1: 'Squad Bravo' };

const ConfirmationList = ({
  title,
  players,
  confirmed,
}: {
  title: string;
  players: MatchPlayer[];
  confirmed: boolean;
}) => (
  <div className="border border-white/5 bg-black/30 px-4 py-3">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-2">
      {title} ({players.length})
    </div>
    {players.length > 0 ? (
      <ul className="space-y-1.5">
        {players.map((player) => (
          <li key={player.pseudo} className="flex items-center gap-2 text-xs text-white/75">
            {confirmed ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-green-400 shrink-0" />
            ) : (
              <Clock className="w-3.5 h-3.5 text-zoyd-yellow shrink-0" />
            )}
            <span className="truncate">{player.pseudo}</span>
            {player.gameId ? (
              <span className="text-white/70 font-mono tracking-wider">{player.gameId}</span>
            ) : null}
            <span className="text-white/70 font-mono uppercase tracking-wider">{teamLabels[player.team]}</span>
          </li>
        ))}
      </ul>
    ) : (
      <p className="text-xs text-white/50">Aucun joueur.</p>
    )}
  </div>
);

interface MatchActionsProps {
  match: Match;
  user: User | null;
  currentPlayer: MatchPlayer | undefined;
  isArbiter: boolean;
  canJoinAsPlayer: boolean;
  canJoinArbiterSlot: boolean;
  canCheckIn: boolean;
  canToggleReady: boolean;
  canLaunch: boolean;
  /**
   * Sortie volontaire : le joueur inscrit (NON createur — le createur passe
   * par la route `cancel`), avant le lancement du match. Garde moteur :
   * `startedAt` ou un resultat ferme la sortie.
   */
  canLeaveMatch: boolean;
  /**
   * Annulation par le createur tant que personne d autre n a pose un pass
   * (serveur : OPPONENTS_PRESENT). Le clic passe par la confirmation
   * `cancelSelf` de la page.
   */
  canCancelSelfMatch: boolean;
  isLeaving: boolean;
  isCancellingSelf: boolean;
  availableSpend: number;
  requiredTopUp: number;
  fundingPath: string;
  roomPublishWindow: { canPublish: boolean; message: string };
  openDisputeRecord: Dispute | undefined;
  /**
   * Le serveur refuse tout litige sur un match clos (meme statut que le
   * reglement : `openDisputeOnServer` leve MATCH_CLOSED). Le formulaire doit
   * donc disparaitre la, sinon le joueur remplit son dossier pour un refus.
   */
  canOpenDispute: boolean;
  closedRecourseMessage?: string;
  /**
   * Fenêtre de confirmation des deux équipes : `null` quand le match
   * n'attend aucune confirmation (tout autre statut).
   */
  confirmation: {
    countdown: string | null;
    confirmedPlayers: MatchPlayer[];
    waitingPlayers: MatchPlayer[];
  } | null;
  /** Joueur du match qui n'a pas encore confirmé le résultat. */
  canConfirmResult: boolean;
  isConfirmingResult: boolean;
  isEscalating: boolean;
  isSubmittingResult: boolean;
  isProcessingAction: boolean;
  isScheduling: boolean;
  isSavingRoom: boolean;
  roomState: {
    scheduleValue: string;
    setScheduleValue: (v: string) => void;
    roomName: string;
    setRoomName: (v: string) => void;
    roomPassword: string;
    setRoomPassword: (v: string) => void;
  };
  scoreState: {
    scoreAlpha: string;
    setScoreAlpha: (v: string) => void;
    scoreBravo: string;
    setScoreBravo: (v: string) => void;
    resultNotes: string;
    setResultNotes: (v: string) => void;
  };
  proofsState: {
    scoreboardProofs: string;
    setScoreboardProofs: (v: string) => void;
    finalResultProofs: string;
    setFinalResultProofs: (v: string) => void;
    roomCaptureProofs: string;
    setRoomCaptureProofs: (v: string) => void;
    extraResultProofs: string;
    setExtraResultProofs: (v: string) => void;
  };
  disputeState: {
    category: DisputeCategory;
    setCategory: (v: DisputeCategory) => void;
    reason: string;
    setReason: (v: string) => void;
    evidence: string;
    setEvidence: (v: string) => void;
    addEvidenceInput: string;
    setAddEvidenceInput: (v: string) => void;
    showAddEvidenceForm: boolean;
    setShowAddEvidenceForm: Dispatch<SetStateAction<boolean>>;
    showArbiterScore: boolean;
    setShowArbiterScore: Dispatch<SetStateAction<boolean>>;
  };
  handlers: {
    join: (team?: 0 | 1) => void;
    joinAsArbiter: () => void;
    leave: () => void;
    cancelSelf: () => void;
    schedule: () => void;
    roomSave: () => void;
    resultSubmit: () => void;
    confirmResult: () => void;
    dispute: () => void;
    checkIn: () => void;
    toggleReady: () => void;
    launch: () => void;
    addEvidence: () => void;
    escalate: () => void;
  };
}

export const MatchActions: React.FC<MatchActionsProps> = React.memo(({
  match,
  user,
  currentPlayer,
  isArbiter,
  canJoinAsPlayer,
  canJoinArbiterSlot,
  canCheckIn,
  canToggleReady,
  canLaunch,
  canLeaveMatch,
  canCancelSelfMatch,
  isLeaving,
  isCancellingSelf,
  availableSpend,
  requiredTopUp,
  fundingPath,
  roomPublishWindow,
  openDisputeRecord,
  canOpenDispute,
  closedRecourseMessage,
  confirmation,
  canConfirmResult,
  isConfirmingResult,
  isEscalating,
  isSubmittingResult,
  isScheduling,
  isSavingRoom,
  roomState,
  scoreState,
  proofsState,
  disputeState,
  handlers,
}) => (
  <>
    <div className="p-6">
      <h2 className="text-lg font-display font-black uppercase italic mb-4">Entrer dans la partie</h2>

      {user && (
        <div className="mb-4 grid grid-cols-1 sm:grid-cols-2 gap-2">
          <Button
                variant="ghost"
                size="sm"
                fullWidth
                animate={false}
            type="button"
            onClick={async () => {
              const url = `${window.location.origin}/mj/match/${match.id}`;
              try {
                await navigator.clipboard.writeText(url);
                toast.success('Lien du match copié — partage-le à ton adversaire.');
              } catch {
                toast.error('Copie impossible : sélectionne manuellement le lien.');
              }
            }}
            className="w-full border border-white/15 text-white/70 py-3 font-display font-black uppercase tracking-widest text-xs italic hover:border-white/40 hover:text-white transition-colors inline-flex items-center justify-center gap-2"
          >
            <Copy className="w-4 h-4" /> COPIER LE LIEN
          </Button>
          <Button
                variant="ghost"
                size="sm"
                fullWidth
                animate={false}
            type="button"
            onClick={async () => {
              const url = `${window.location.origin}/mj/match/${match.id}`;
              if (!navigator.share) {
                toast.error('Partage natif indisponible ici : copie le lien.');
                return;
              }
              try {
                await navigator.share({ title: 'Match ZOYD', text: `Rejoins mon match ${match.format} sur ZOYD`, url });
              } catch {
                // annulé par l'utilisateur : rien à signaler
              }
            }}
            className="w-full border border-white/15 text-white/70 py-3 font-display font-black uppercase tracking-widest text-xs italic hover:border-white/40 hover:text-white transition-colors inline-flex items-center justify-center gap-2"
          >
            <Share className="w-4 h-4" /> PARTAGER
          </Button>
        </div>
      )}

      {!user && (
        <div className="space-y-4">
          <p className="text-white/70 text-sm">
            Connecte-toi pour rejoindre une équipe, suivre la salle et discuter avec les autres joueurs.
          </p>
          <Link to="/auth/login" className="inline-flex items-center gap-2 bg-white text-black px-5 py-3 font-display font-black uppercase tracking-widest text-xs italic">
            Se connecter
          </Link>
        </div>
      )}

      {user && canJoinAsPlayer && (
        <div className="space-y-4">
          <div className="border border-white/10 bg-black/40 p-4 text-sm text-white/60">
            Ton solde dispo: <span className="text-zoyd-yellow font-display font-black">{formatZC(availableSpend)}</span>
          </div>
          {requiredTopUp > 0 ? (
            <div className="border border-zoyd-yellow/20 bg-zoyd-yellow/5 p-4 text-sm text-white/70">
              Il te manque{' '}
              <span className="font-display font-black text-zoyd-yellow">{formatZC(requiredTopUp)}</span>{' '}
              pour bloquer ton pass sur ce match.
              <div className="mt-3">
                <Link
                  to={fundingPath}
                  className="inline-flex items-center gap-2 border border-zoyd-yellow/30 px-4 py-3 text-[10px] font-display font-black uppercase tracking-widest text-zoyd-yellow hover:bg-zoyd-yellow hover:text-black transition-colors"
                >
                  Ajouter mes ZC
                </Link>
              </div>
            </div>
          ) : null}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <Button
                variant="secondary"
                size="md"
                animate={false} onClick={() => handlers.join(0)} className="bg-white text-black py-4 font-display font-black uppercase tracking-widest text-xs italic hover:bg-zoyd-yellow transition-colors">
              REJOINDRE ALPHA
            </Button>
            <Button
                variant="primary"
                size="md"
                animate={false} onClick={() => handlers.join(1)} className="border border-white/10 py-4 font-display font-black uppercase tracking-widest text-xs italic hover:border-white transition-colors">
              REJOINDRE BRAVO
            </Button>
            <Button
                variant="secondary"
                size="md"
                animate={false} onClick={() => handlers.join()} className="border border-zoyd-blue/30 text-zoyd-blue py-4 font-display font-black uppercase tracking-widest text-xs italic hover:bg-zoyd-blue hover:text-black transition-colors">
              PLACEMENT AUTO
            </Button>
          </div>
        </div>
      )}

      {user && canJoinArbiterSlot && (
        <>
          <Button
                variant="secondary"
                size="md"
                fullWidth
                animate={false} onClick={handlers.joinAsArbiter} className="mt-4 w-full bg-zoyd-yellow text-black py-4 font-display font-black uppercase tracking-widest text-xs italic hover:bg-white transition-colors">
            POSTULER COMME ARBITRE (COMMISSION: {formatZC(getArbiterFee(match))})
          </Button>
          {user.role === 'admin' && (
            <p className="mt-2 text-[10px] font-mono uppercase tracking-widest text-white/50">
              Mode admin : la 2FA du compte est exigée avant de postuler (Paramètres &gt; Sécurité).
            </p>
          )}
        </>
      )}

      {currentPlayer && (
        <div className="space-y-4">
          {/* P0-5 : ordre numéroté — avant, Présence et Ready côte à côte
              sans ordre, le joueur ne savait pas quoi faire en premier. */}
          <ol className="text-[10px] font-mono uppercase tracking-widest text-white/60 space-y-1">
            <li>1 — Confirme ta présence (check-in)</li>
            <li>2 — Passe prêt quand ton équipe est complète</li>
            <li>3 — L'arbitre lance le match et partage la salle CODM</li>
          </ol>
          <div className="grid md:grid-cols-2 gap-3">
            <Button
                variant="primary"
                size="md"
                animate={false}
              onClick={handlers.checkIn}
              disabled={!canCheckIn || currentPlayer.isCheckedIn}
              className="bg-white text-black py-4 font-display font-black uppercase tracking-widest text-xs italic disabled:opacity-30"
            >
              {currentPlayer.isCheckedIn ? '✓ 1. Présence confirmée' : '1. Confirmer ma présence'}
            </Button>
            <Button
                variant="primary"
                size="md"
                animate={false}
              onClick={handlers.toggleReady}
              disabled={!canToggleReady}
              className="border border-zoyd-yellow/30 text-zoyd-yellow py-4 font-display font-black uppercase tracking-widest text-xs italic disabled:opacity-30"
            >
              {currentPlayer.isReady ? '✓ 2. Prêt (retirer)' : '2. Je suis prêt'}
            </Button>
          </div>
          <p className="text-xs text-white/70">
            Ton pass reste verrouillé jusqu&apos;au lancement : tu peux te retirer (remboursement intégral) avant le coup d&apos;envoi. Une fois le match lancé, la place engage les pass.
          </p>
          {match.scheduledAt ? (
            <p className="text-xs text-white/70">
              Présence attendue avant l'heure confirmee. Toute équipe incomplète a l'heure du match passe automatiquement en forfait.
            </p>
          ) : null}
          {canLeaveMatch && (
            <Button
                variant="secondary"
                size="md"
                fullWidth
                animate={false}
              onClick={handlers.leave}
              disabled={isLeaving}
              className="w-full border border-white/10 py-3 font-display font-black uppercase tracking-widest text-xs italic text-white/60 hover:text-white hover:border-white transition-colors disabled:opacity-40"
            >
              {isLeaving ? 'En cours...' : 'ME RETIRER DU MATCH (REMBOURSÉ)'}
            </Button>
          )}
        </div>
      )}

      {canCancelSelfMatch && (
        <div className="border-t border-white/5 pt-5">
          <Button
                variant="secondary"
                size="md"
                fullWidth
                animate={false}
            onClick={handlers.cancelSelf}
            disabled={isCancellingSelf}
            className="w-full border border-red-500/30 bg-red-500/10 py-3 font-display font-black uppercase tracking-widest text-xs italic text-red-400 hover:bg-red-400/10 transition-colors disabled:opacity-40"
          >
            {isCancellingSelf ? 'En cours...' : 'ANNULER CE MATCH (REMBOURSEMENT INTÉGRAL)'}
          </Button>
          <p className="mt-2 text-xs text-white/50">
            Personne n&apos;a encore rejoint ton match : tu peux retirer ton offre et reprendre ton pass tant que le match n&apos;est pas lancé.
          </p>
        </div>
      )}

      {isArbiter && (
        <div className="space-y-5">
          <div className="border border-white/10 bg-black/40 p-4 text-sm text-white/65">
            <div className="text-[10px] font-mono uppercase tracking-widest text-zoyd-blue mb-2">
              Publication de salle
            </div>
            <p>{roomPublishWindow.message}</p>
          </div>

          <div className="grid md:grid-cols-2 gap-3">
            <input
              type="datetime-local"
              value={roomState.scheduleValue}
              onChange={(event) => roomState.setScheduleValue(event.target.value)}
              aria-label="Horaire du match"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <Button
                variant="danger"
                size="md"
                animate={false} onClick={handlers.schedule} disabled={isScheduling} className="bg-white text-black py-3 font-display font-black uppercase tracking-widest text-xs italic disabled:opacity-40">
              {isScheduling ? 'En cours...' : "Valider l'horaire"}
            </Button>
          </div>

          <div className="grid md:grid-cols-2 gap-3">
            <input
              type="text"
              value={roomState.roomName}
              onChange={(event) => roomState.setRoomName(event.target.value)}
              placeholder="Nom de la salle CODM"
              aria-label="Nom de la salle"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <input
              type="text"
              value={roomState.roomPassword}
              onChange={(event) => roomState.setRoomPassword(event.target.value)}
              placeholder="Mot de passe de la salle"
              aria-label="Mot de passe de la salle"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
          </div>

          <div className="grid md:grid-cols-2 gap-3">
            <Button
                variant="primary"
                size="md"
                animate={false} onClick={handlers.roomSave} disabled={!roomPublishWindow.canPublish || isSavingRoom} className="border border-zoyd-blue/30 text-zoyd-blue py-3 font-display font-black uppercase tracking-widest text-xs italic hover:bg-zoyd-blue hover:text-black transition-colors disabled:opacity-30">
              {isSavingRoom ? 'En cours...' : 'Partager la salle'}
            </Button>
            <Button
                variant="secondary"
                size="md"
                animate={false} onClick={handlers.launch} disabled={!canLaunch} className="bg-zoyd-yellow text-black py-3 font-display font-black uppercase tracking-widest text-xs italic disabled:opacity-30 hover:bg-white transition-colors">
              DÉMARRER LE MATCH
            </Button>
          </div>

          <div className="border-t border-white/5 pt-5 space-y-3">
            <h3 className="text-sm font-display font-black uppercase italic">Fin de match</h3>
            <div className="grid md:grid-cols-2 gap-3">
              <input
                type="number"
                value={scoreState.scoreAlpha}
                onChange={(event) => scoreState.setScoreAlpha(event.target.value)}
                placeholder="Score Alpha"
                aria-label="Score de l'équipe Alpha"
                className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
              />
              <input
                type="number"
                value={scoreState.scoreBravo}
                onChange={(event) => scoreState.setScoreBravo(event.target.value)}
                placeholder="Score Bravo"
                aria-label="Score de l'équipe Bravo"
                className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
              />
            </div>
            <textarea
              value={scoreState.resultNotes}
              onChange={(event) => scoreState.setResultNotes(event.target.value)}
              placeholder="Ce qu'il faut retenir de la fin de match"
              aria-label="Notes de fin de match"
              className="w-full min-h-24 bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <input
              type="text"
              value={proofsState.scoreboardProofs}
              onChange={(event) => proofsState.setScoreboardProofs(event.target.value)}
              placeholder="Captures d'écran (liens ou refs, séparés par des virgules)"
              aria-label="Liens des scores"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <input
              type="text"
              value={proofsState.finalResultProofs}
              onChange={(event) => proofsState.setFinalResultProofs(event.target.value)}
              placeholder="Ecran final / victoire (liens ou refs)"
              aria-label="Preuves du résultat final"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <input
              type="text"
              value={proofsState.roomCaptureProofs}
              onChange={(event) => proofsState.setRoomCaptureProofs(event.target.value)}
              placeholder="Capture de salle ou configuration de la salle (optionnel)"
              aria-label="Capture de salle"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <input
              type="text"
              value={proofsState.extraResultProofs}
              onChange={(event) => proofsState.setExtraResultProofs(event.target.value)}
              placeholder="Autres preuves utiles (clips, captures, etc.)"
              aria-label="Autres preuves"
              className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <Button
                variant="primary"
                size="md"
                fullWidth
                animate={false}
              onClick={handlers.resultSubmit}
              disabled={isSubmittingResult}
              className={`w-full py-4 font-display font-black uppercase tracking-widest text-xs italic ${
                isSubmittingResult
                  ? 'bg-white/50 text-black/50 cursor-not-allowed'
                  : 'bg-white text-black hover:bg-zoyd-yellow'
              }`}
            >
              {isSubmittingResult ? 'Soumission en cours...' : 'Valider le score final'}
            </Button>
          </div>
        </div>
      )}
    </div>

    {confirmation ? (
      <div className="border-t border-white/5 p-6 space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Hourglass className="w-4 h-4 text-zoyd-yellow shrink-0" />
            <h2 className="text-lg font-display font-black uppercase italic">Confirmation des équipes</h2>
          </div>
          {confirmation.countdown ? (
            <div className="text-[10px] font-mono uppercase tracking-widest text-zoyd-yellow border border-zoyd-yellow/30 bg-zoyd-yellow/5 px-3 py-1 shrink-0">
              {confirmation.countdown}
            </div>
          ) : null}
        </div>

        <p className="text-sm text-white/70">
          Aucun ZC n'est verse tant que chaque joueur n'a pas confirme ce score. Passe le delai, le match est regle
          automatiquement. D'ici la, tu peux encore ouvrir un litige.
        </p>

        <div className="grid md:grid-cols-2 gap-3">
          <ConfirmationList title="Ont confirme" players={confirmation.confirmedPlayers} confirmed />
          <ConfirmationList title="Restent a confirmer" players={confirmation.waitingPlayers} confirmed={false} />
        </div>

        {canConfirmResult ? (
          <Button
                variant="primary"
                size="md"
                fullWidth
                animate={false}
            onClick={handlers.confirmResult}
            disabled={isConfirmingResult}
            className={`w-full py-4 font-display font-black uppercase tracking-widest text-xs italic ${
              isConfirmingResult
                ? 'bg-white/50 text-black/50 cursor-not-allowed'
                : 'bg-zoyd-yellow text-black hover:bg-white'
            }`}
          >
            {isConfirmingResult ? 'Confirmation en cours...' : 'Confirmer que l\'adversaire a gagné'}
          </Button>
        ) : (
          <p className="text-xs text-white/60">
            {confirmation.waitingPlayers.some((player) => player.isMe)
              ? 'Tu as deja confirme ce resultat. On attend les autres joueurs.'
              : 'Tu n\'es pas joueur sur ce match : tu ne peux pas confirmer le resultat.'}
          </p>
        )}
      </div>
    ) : null}

    <div className="overflow-hidden">
      {openDisputeRecord ? (
        <div>
          <div className="bg-red-500/10 border-b border-red-500/30 px-6 py-4 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <ShieldAlert className="w-5 h-5 text-red-400 shrink-0" />
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.3em] text-red-400 mb-0.5">
                  {openDisputeRecord.level >= 2 ? 'Litige — Niveau Admin' : 'Litige en cours'}
                </div>
                <div className="text-sm font-display font-black uppercase italic text-white">
                  Dossier ouvert par {openDisputeRecord.openedByPseudo || 'Inconnu'}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className={`text-[10px] font-mono uppercase tracking-widest border px-2 py-1 ${openDisputeRecord.level >= 2 ? 'border-red-400/40 text-red-400 bg-red-400/10' : 'border-orange-400/30 text-orange-400 bg-orange-400/5'}`}>
                NIV. {openDisputeRecord.level || 1}
              </span>
              {openDisputeRecord.prizePoolFrozen && (
                <span className="text-[10px] font-mono uppercase tracking-widest border border-zoyd-yellow/30 text-zoyd-yellow bg-zoyd-yellow/5 px-2 py-1">
                  Récompenses bloquées
                </span>
              )}
            </div>
          </div>

          <div className="p-6 space-y-5">
            <div className="grid md:grid-cols-2 gap-3">
              <RuleRow label="Ticket" value={openDisputeRecord.id} />
              <RuleRow label="Catégorie" value={disputeCategoryLabels[openDisputeRecord.category]} />
            </div>

            <div className="border border-white/10 bg-black/30 px-4 py-3">
              <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-2">Motif déclaré</div>
              <div className="text-sm text-white/80 leading-relaxed">{openDisputeRecord.reason}</div>
            </div>

            <div>
              <div className="text-[10px] font-mono uppercase tracking-widest text-white/60 mb-3">
                Pièces jointes ({openDisputeRecord.evidence.length})
              </div>
              {openDisputeRecord.evidence.length > 0 ? (
                <div className="space-y-1.5">
                  {openDisputeRecord.evidence.map((item: string, i: number) => {
                    let isSafe: boolean;
                    try {
                      const u = new URL(item);
                      isSafe = u.protocol === 'https:';
                    } catch {
                      isSafe = item.startsWith('http');
                    }
                    return (
                      <a
                        key={i}
                        href={isSafe ? item : undefined}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`flex items-center gap-2 text-xs font-mono break-all transition-colors ${isSafe ? 'text-zoyd-blue hover:text-white' : 'text-white/60 cursor-default'}`}
                      >
                        <ExternalLink className="w-3 h-3 shrink-0" />
                        {item}
                      </a>
                    );
                  })}
                </div>
      ) : (
                <p className="text-xs text-white/60 italic">Aucune pièce jointe.</p>
              )}
            </div>

            {(!!currentPlayer || isArbiter) && (
              <div className="border-t border-white/5 pt-4">
                {/* PIEGE (audit UI) : `min-h-6` (24 px). En dessous, la
                    cible fait 16 px : trop petit pour le doigt
                    (WCAG 2.5.8). Ce bouton n apparait qu avec un litige
                    ouvert - l audit de base ne le voyait pas. */}
                <Button
                variant="primary"
                size="md"
                animate={false}
                  onClick={() => disputeState.setShowAddEvidenceForm((v) => !v)}
                  className="flex items-center gap-2 min-h-6 text-[10px] font-mono uppercase tracking-widest text-white/70 hover:text-zoyd-blue transition-colors"
                >
                  <PlusCircle className="w-3.5 h-3.5" aria-hidden="true" />
                  Ajouter une preuve au dossier
                  {disputeState.showAddEvidenceForm ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                </Button>

                {disputeState.showAddEvidenceForm && (
                  <div className="mt-3 flex gap-3">
                    <input
                      type="text"
                      value={disputeState.addEvidenceInput}
                      onChange={(e) => disputeState.setAddEvidenceInput(e.target.value)}
                      placeholder="Liens ou refs séparés par des virgules"
                      aria-label="Ajouter des preuves"
                      className="flex-1 bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
                    />
                    <Button
                variant="ghost"
                size="link"
                animate={false}
                      onClick={handlers.addEvidence}
                      className="px-5 py-3 border border-zoyd-blue/30 text-zoyd-blue text-[10px] font-display font-black uppercase tracking-widest hover:bg-zoyd-blue hover:text-black transition-colors"
                    >
                      Envoyer
                    </Button>
                  </div>
                )}
              </div>
            )}

            {isArbiter && (
              <div className="border border-orange-500/20 bg-orange-500/5 p-4 space-y-4">
                <div className="flex items-center gap-2">
                  <Gavel className="w-4 h-4 text-orange-400" />
                  <span className="text-[10px] font-mono uppercase tracking-[0.3em] text-orange-400">Console Arbitre</span>
                </div>

                <div>
                  <Button
                variant="secondary"
                size="sm"
                fullWidth
                animate={false}
                    onClick={() => disputeState.setShowArbiterScore((v) => !v)}
                    className="w-full flex items-center justify-between gap-3 border border-white/10 px-4 py-3 text-[10px] font-display font-black uppercase tracking-widest hover:border-white/30 transition-colors"
                  >
                    <span className="flex items-center gap-2">
                      <Trophy className="w-3.5 h-3.5 text-zoyd-yellow" />
                      Trancher le litige — Valider le score
                    </span>
                    {disputeState.showArbiterScore ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  </Button>

                  {disputeState.showArbiterScore && (
                    <div className="mt-3 space-y-3 border border-white/5 p-4 bg-black/30">
                      <div className="grid md:grid-cols-2 gap-3">
                        <input
                          type="number"
                          value={scoreState.scoreAlpha}
                          onChange={(e) => scoreState.setScoreAlpha(e.target.value)}
                          placeholder="Score Alpha"
                          aria-label="Score Alpha (arbitre)"
                          className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
                        />
                        <input
                          type="number"
                          value={scoreState.scoreBravo}
                          onChange={(e) => scoreState.setScoreBravo(e.target.value)}
                          placeholder="Score Bravo"
                          aria-label="Score Bravo (arbitre)"
                          className="bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
                        />
                      </div>
                      <textarea
                        value={scoreState.resultNotes}
                        onChange={(e) => scoreState.setResultNotes(e.target.value)}
                        placeholder="Notes d'arbitrage sur ce litige..."
                        aria-label="Notes d'arbitrage"
                        className="w-full min-h-20 bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
                      />
                      <Button
                variant="ghost"
                size="link"
                fullWidth
                animate={false}
                        onClick={handlers.resultSubmit}
                        disabled={isSubmittingResult}
                        className={`w-full py-3 font-display font-black uppercase tracking-widest text-xs italic transition-colors ${
                          isSubmittingResult
                            ? 'bg-zoyd-yellow/50 text-black/50 cursor-not-allowed'
                            : 'bg-zoyd-yellow text-black hover:bg-white'
                        }`}
                      >
                        {isSubmittingResult ? 'Soumission en cours...' : 'Valider le score & clore le litige'}
                      </Button>
                    </div>
                  )}
                </div>

                {(openDisputeRecord.level || 1) < 2 && (
                  <div className="border-t border-white/5 pt-4">
                    <p className="text-xs text-white/70 mb-3">
                      Impossible de trancher ? L'équipe d'administration ZOYD peut prendre le relais.
                    </p>
                    <Button
                variant="primary"
                size="md"
                animate={false}
                      onClick={handlers.escalate}
                      disabled={isEscalating}
                      className="flex items-center gap-2 border border-red-500/30 text-red-400 px-4 py-3 text-[10px] font-display font-black uppercase tracking-widest hover:bg-red-500/10 transition-colors disabled:opacity-40"
                    >
                      <Flame className="w-3.5 h-3.5" />
                      {isEscalating ? 'Escalade en cours…' : 'Escalader à l\'Administration'}
                    </Button>
                  </div>
                )}

                {(openDisputeRecord.level || 1) >= 2 && (
                  <div className="border border-red-400/20 bg-red-400/5 px-4 py-3 text-xs text-red-300">
                    Litige escaladé le {openDisputeRecord.escalatedAt ? new Date(openDisputeRecord.escalatedAt).toLocaleString('fr-FR') : '—'} par {openDisputeRecord.escalatedByPseudo || 'arbitre'}. Un admin va intervenir.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

      ) : canOpenDispute ? (
        <div className="p-6">
          <div className="flex items-center gap-3 mb-4">
            <AlertTriangle className="w-4 h-4 text-zoyd-yellow" />
            <h2 className="text-lg font-display font-black uppercase italic">Un souci sur ce match ?</h2>
          </div>
          <div className="space-y-3">
            <select
              value={disputeState.category}
              onChange={(event) => disputeState.setCategory(event.target.value as DisputeCategory)}
              aria-label="Catégorie du litige"
              className="w-full bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            >
              {Object.entries(disputeCategoryLabels).map(([value, label]) => (
                <option key={value} value={value} className="bg-zoyd-black">
                  {label}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={disputeState.reason}
              onChange={(event) => disputeState.setReason(event.target.value)}
              placeholder="Raison du litige"
              aria-label="Raison du litige"
              className="w-full bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <textarea
              value={disputeState.evidence}
              onChange={(event) => disputeState.setEvidence(event.target.value)}
              placeholder="Screenshots, logs de salle ou preuves, séparés par des virgules"
              aria-label="Preuves du litige"
              className="w-full min-h-24 bg-black border border-white/10 px-4 py-3 text-sm text-white focus:border-zoyd-blue"
            />
            <Button
                variant="danger"
                size="md"
                fullWidth
                animate={false} onClick={handlers.dispute} className="w-full border border-white/10 py-4 font-display font-black uppercase tracking-widest text-xs italic hover:border-red-400 hover:text-red-300 transition-colors">
              Ouvrir un litige
            </Button>
          </div>
        </div>
      ) : match.status !== 'cancelled' && match.status !== 'finished' && match.status !== 'forfeited' && match.status !== 'archived' && match.result?.payoutDistributed !== true ? (
        <div className="p-6">
          <div className="flex items-center gap-3 mb-3">
            <ShieldAlert className="w-4 h-4 text-zoyd-blue" />
            <h2 className="text-lg font-display font-black uppercase italic text-white">Espace spectateur</h2>
          </div>
          <p className="text-sm text-white/60">
            Tu n&apos;es ni joueur ni arbitre sur ce match : tu peux le suivre ici, mais rouvrir un litige
            n&apos;est réserve qu&apos;aux joueurs et à l&apos;arbitre. Rejoins une équipe pour y participer.
          </p>
        </div>
      ) : (
        <div className="p-6">
          <div className="flex items-center gap-3 mb-3">
            <AlertTriangle className="w-4 h-4 text-white/70" />
            <h2 className="text-lg font-display font-black uppercase italic text-white/50">Match clos</h2>
          </div>
          <p className="text-sm text-white/50">
            {closedRecourseMessage
              || 'Ce match est cloture : ses récompenses sont deja regles, le litige n est plus possible.'}
          </p>
        </div>
      )}
    </div>
  </>
));
