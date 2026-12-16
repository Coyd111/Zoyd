/**
 * Contrats feuilles des matchs partages entre les ecrans, l'API et le store.
 * Les transitions de statut restent dans features/match/lib/matchStatus.ts.
 */
import type { User } from './auth';
import type { MatchStatus } from '../../features/match/lib/matchStatus';

export type MatchFormat = '1VS1' | '2VS2' | '3VS3' | '4VS4' | '5VS5';

export type MatchVisibility = 'public' | 'private';
export type MatchTeam = 0 | 1;
export type ControllerRestriction = User['controllerType'] | 'open';
export type DeviceRestriction = User['device'] | 'open';

export interface MatchPlayer {
  pseudo: string;
  /**
   * Repère STABLE du joueur, à côté d'un pseudo librement modifiable.
   *
   * `gameId` est fixé à l'inscription et n'est pas modifiable, et il figure
   * déjà dans les profils publics : l'afficher permet à l'arbitre de distinguer
   * deux joueurs même si l'un d'eux se renomme en cours de route.
   */
  gameId?: string | null;
  team: MatchTeam;
  joinedAt: string;
  trustScore: number;
  rankMJ?: string;
  controllerType?: User['controllerType'];
  device?: User['device'];
  isReady: boolean;
  isCheckedIn: boolean;
  checkedInAt?: string;
  isCaptain: boolean;
  /**
   * `true` si ce joueur est le demandeur de la réponse. Le serveur retire
   * `userId` du payload (les UUID internes ne doivent pas fuiter) et le
   * remplace par ce drapeau, calculé POUR chaque destinataire : c'est le seul
   * moyen de retrouver son propre slot. Conséquence : sur un match observé par
   * quelqu'un d'autre, `isMe` vaut `false` pour tout le monde.
   */
  isMe: boolean;
  /**
   * Le joueur a déjà confirmé le résultat. Remplace l'accès à
   * `result.confirmedByTeams`, qui ne contient que des userId (illisibles ici).
   */
  hasConfirmed: boolean;
}

export interface MatchArbiter {
/**
 * `userId` n'est PLUS envoyé par le serveur (sanitizeMatchForBroadcast le
 * retire comme pour les joueurs). Le garder dans le type autorisait le
 * compilateur a valider `arbiter?.userId === user.id`, qui vaut toujours
 * false a l'execution : un piege silencieux. Utiliser `isMe`.
 */
pseudo: string;
  assignedAt: string;
  trustScore: number;
  // P13 C2 (audit-3) : roomName/roomPassword de l'arbitre ne sont PLUS
  // envoyes (sanitizeMatchForBroadcast les retire comme le userId ci-dessus).
  // La salle voyage dans `match.room`, par destinataire. roomPublishedAt
  // reste livre et affiche (MatchRules).
  roomPublishedAt?: string;
  hasSubmittedResult: boolean;
  /** Même contrat que `MatchPlayer.isMe` : calculé pour le demandeur. */
  isMe?: boolean;
}

export interface MatchProofBundle {
  scoreboard: string[];
  finalResult: string[];
  roomCapture: string[];
  extraEvidence: string[];
}

export interface MatchResult {
  winnerTeam: MatchTeam;
  scores: { team0: number; team1: number };
  screenshots: string[];
  proofs?: MatchProofBundle;
  proofHash?: string;
  arbiterNotes?: string;
  resolutionType?: 'played' | 'forfeit';
  forfeitTeam?: MatchTeam;
  submittedBy: string;
  submittedAt: string;
  confirmedByTeams: string[];
  /**
   * `'pending'` = résultat écrit mais cagnotte NON versée (fenêtre de
   * confirmation ouverte, ou règlement en attente). `true`/`false` = la
   * distribution a été tentée. Seul `true` autorise à compter le match
   * comme gagné/perdu.
   */
  payoutDistributed: 'pending' | boolean;
}

export type DisputeCategory = 'result' | 'room_issue' | 'no_show' | 'conduct' | 'other';

export interface Dispute {
  id: string;
  level: 1 | 2 | 3;
  category: DisputeCategory;
  reason: string;
  evidence: string[];
  requestedBy: string;
  openedByPseudo?: string;
  escalatedByPseudo?: string;
  status: 'open' | 'under_review' | 'resolved' | 'rejected';
  resolution?: string;
  createdAt: string;
  openedAt?: string;
  escalatedAt?: string;
  resolvedAt?: string;
  prizePoolFrozen: boolean;
}

export interface MatchRules {
  mode: string;
  map: string;
  scoreTarget: number;
  bestOf: number;
  weaponRestrictions?: string;
  pointstreaks?: 'allowed' | 'restricted';
  meleeAllowed?: boolean;
  /**
   * P3 02/11/2026 : convention "picks en alternance" choisie a la creation
   * (BO3+) : absente sur les vieux matchs, aucun effet moteur - le serveur
   * stocke rules tel quel.
   */
  picksAlternate?: boolean;
  /** Limites de temps CODM (P1 02/11/2026) : absentes sur les vieux matchs. */
  timeLimitSeconds?: number;
  timeLimitScope?: 'match' | 'round';
  operatorSkills?: 'allowed' | 'restricted';
  notes?: string;
}

export type MatchPayoutType = 'prize_win' | 'arbitration_fee';

/**
 * Un versement reels effectue sur un match (A9) : part d'un gagnant
 * (`prize_win`) ou commission de l'arbitre (`arbitration_fee`), tel que le
 * reglement l'a servi - pas ce que la creation avait prevu.
 */
export interface MatchPayoutEntry {
  /** UUID interne : absent du payload public (le sanitiseur le retire). */
  userId?: string;
  pseudo?: string;
  amount: number;
  type: MatchPayoutType;
  /** true si ce versement est celui du lecteur (remap du sanitiseur). */
  isMe?: boolean;
  paidAt?: string;
}

/**
 * La salle CODM livree PAR destinataire (P13 C2, audit-3) : le serveur ne la
 * donne qu'aux participants du match, a son arbitre et a un admin — meme
 * modele que `isMe`. Sans cette livraison, `canLaunch` restait toujours
 * false et tout match arbitre etait inerte depuis l'UI. Absente (ou
 * `null`/`null`) tant que l'arbitre n'a pas partage la salle.
 */
export interface MatchRoom {
  name: string | null;
  password: string | null;
}

export interface Match {
  id: string;
  creatorId: string;
  creatorPseudo: string;
  /**
   * Livre PAR DESTINATAIRE (meme modele que le `isMe` du roster) : le
   * `creatorId` brut ne sort jamais du payload (S4 — pas d UUID de compte
   * en public). Vrai pour le createur lui-meme, absent pour les autres.
   */
  isCreator?: boolean;
  format: MatchFormat;
  teamSize: number;
  maxPlayers: number;
  rules: MatchRules;
  entryFee: number;
  prizePool: number;
  zoydFee: number;
  arbiterFee: number;
  /**
   * Partition calculee par le serveur sur la cagnotte reellement verrouillee.
   * Source unique pour l'affichage : le front ne recalcule plus `pot * 0.98`.
   */
  projectedPayouts?: {
    basis: number;
    locked: boolean;
    arbiterFee: number;
    winner: number;
    perWinner: number;
  };
  /**
   * Versements REELLEMENT effectues (A9, audit-2) : ecrit par le serveur au
   * fil du reglement. L'UUID de chaque paye ne sort pas du payload (le
   * sanitiseur le remplace par `isMe`, comme pour le roster) ; une part
   * reconnue par `isMe` prime sur toute projection pour les gains du
   * lecteur (profileMetrics).
   */
  payouts?: MatchPayoutEntry[];
  visibility: MatchVisibility;
  deviceRestriction: DeviceRestriction;
  controllerRestriction: ControllerRestriction;
  status: MatchStatus;
  players: MatchPlayer[];
  arbiter?: MatchArbiter;
  result?: MatchResult;
  dispute?: Dispute;
  disputes: Dispute[];
  scheduledAt?: string;
  startedAt?: string;
  finishedAt?: string;
  /** ISO : fin de la fenêtre de confirmation, présente sur 'awaiting_confirmation'. */
  confirmationDeadline?: string;
  /**
   * Salle CODM livree PAR destinataire (P13 C2) : absente pour un lecteur
   * exterieur. Les champs bruts `roomName`/`roomPassword` ne sortent JAMAIS
   * du serveur — ne pas les attendre sur ce type.
   */
  room?: MatchRoom;
  chatChannelId: string;
  channelId: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  trustScoreMin?: number;
  isInstant: boolean;
}

export interface MatchFilters {
  format?: MatchFormat | 'all';
  status?: MatchStatus | 'all';
  minTrustScore?: number;
}

export interface CreateMatchInput {
  creatorId: string;
  creatorPseudo: string;
  creatorTrustScore: number;
  creatorControllerType: User['controllerType'];
  creatorDevice: User['device'];
  creatorRankMJ?: string;
  creatorTeam?: MatchTeam;
  format: MatchFormat;
  rules: MatchRules;
  entryFee: number;
  visibility?: MatchVisibility;
  trustScoreMin?: number;
  isInstant?: boolean;
}
