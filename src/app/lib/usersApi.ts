import { authorizedGet } from './apiClient';

export interface SearchUser {
  id: string;
  pseudo: string;
  avatar?: string;
  country: string;
  trustScore: number;
  controllerType: string;
  isOnline: boolean;
}

export interface PublicUser {
  id: string;
  pseudo: string;
  avatar?: string;
  country?: string;
  controllerType?: string;
  rankMJ?: string;
  rankBR?: string;
  levelCODM?: number;
  streamerMode?: boolean;
  streamerPseudo?: string;
  trustScore?: number;
  dateJoined?: string;
  isOnline?: boolean;
  stats?: {
    totalMatches?: number;
    totalEarnings?: number;
    wins?: number;
    losses?: number;
    winRate?: number;
  };
}

interface SearchResponse {
  ok: boolean;
  users: SearchUser[];
}

/**
 * Recherche un joueur par pseudo.
 *
 * L ERREUR EST PROPAGEE (et non absorbee en liste vide) : une panne reseau
 * ou un serveur injoignable se lisait comme « ce joueur n existe pas »,
 * et le joueur en concluait que son pseudo etait faux.
 */
export const searchUsers = async (query: string): Promise<SearchUser[]> => {
  const res = await authorizedGet<SearchResponse>(`/api/users/search?q=${encodeURIComponent(query)}`);
  return res.users || [];
};

/** Profil public assaini par le serveur (aucun email/téléphone/portefeuille). */
export const fetchPublicUser = async (userId: string): Promise<PublicUser> => {
  const res = await authorizedGet<{ ok: boolean; user: PublicUser }>(`/api/users/${encodeURIComponent(userId)}`);
  return res.user;
};
