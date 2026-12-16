/**
 * Contrats feuilles du domaine social.
 * Le Report d'echange de socialApi reste un contrat distinct de celui-ci.
 */
export type FriendStatus = 'online' | 'offline' | 'in_match' | 'in_lobby';
export type FriendRequestStatus = 'pending' | 'accepted' | 'blocked' | 'declined';

export interface Friend {
  id: string;
  pseudo: string;
  avatar?: string;
  country: string;
  status: FriendStatus;
  lastSeen?: string;
  isStreamer: boolean;
  controllerType: string;
  trustScore: number;
}

/**
 * Ce que le serveur renvoie réellement pour un ami : le profil public
 * (`getPublicUserById`), donc sans `status`/`isStreamer` mais avec
 * `streamerMode`. Ces deux champs sont dérivés par `hydrateFromServer`.
 */
export type FriendProfileInput = Omit<Friend, 'status' | 'isStreamer'> & { streamerMode?: boolean };

export interface FriendRequest {
  id: string;
  senderId: string;
  senderPseudo: string;
  senderAvatar?: string;
  status: FriendRequestStatus;
  timestamp: string;
  message?: string;
}

/**
 * La demande telle que le SERVEUR la produit (voie REST comme voie hydrate) :
 * `senderPseudo`, `status` et `timestamp` ne sont pas garantis — P12 C1
 * (audit-3). La normalisation vers `FriendRequest` est UNIQUE
 * (`normalizeServerRequest`) : les deux voies d'entree doivent produire le
 * meme objet, sinon l'une des deux casse le rendu.
 */
export type ServerFriendRequestInput = Omit<FriendRequest, 'senderPseudo' | 'timestamp' | 'status'>
  & Partial<Pick<FriendRequest, 'senderPseudo' | 'timestamp' | 'status'>>;

export interface Report {
  id: string;
  targetId: string;
  reason: 'toxic_behavior' | 'cheating' | 'no_show' | 'harassment' | 'other';
  description: string;
  timestamp: string;
  status: 'pending' | 'reviewed' | 'resolved';
  /**
   * Champs de moderation, absents sur un signalement fabrique localement et
   * sur les lignes plus anciennes. Optionnels pour que les consommateurs
   * existants (`communityInsights`) n aient pas a les traiter.
   */
  severity?: 'grave' | 'moyenne' | 'legere' | 'a_qualifier';
  reporterPseudo?: string;
  resolution?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
}
