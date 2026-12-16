/**
 * server/br-model.mjs - Catalogues, normalisation et validation du Battle Royale.
 *
 * Module sans persistance, wallet, mutex ou settlement. `br-engine.mjs` reste
 * la façade publique historique et réexporte ces contrats pour ses consommateurs.
 */
import { makeError, getNow, roundAmount } from './utils.mjs';

/**
 * Maps BR COD Mobile en vigueur (verifie le 04/10/2026 ; cap Krai corrige
 * le 02/11/2026 apres recherche CODM - 40 joueurs et non 100 ; Verdansk
 * ajoute le 19/11/2026 avec la Saison 10).
 *
 * Alcatraz a RETIRE : remplace par Rebirth Island le 22/04/2026 (Season 4).
 * Ne pas le remettre dans la liste, il n'existe plus en jeu.
 *
 * - Verdansk (S10, 11/11/2026) : carte massive, plus de 15 POI, vehicules
 *   et Buy Stations (communique officiel du 04/11/2026 + guide de map).
 *   Cap 100 NON PUBLIE par les sources : affiche NON CONFIRME, jamais
 *   presente comme un fait. Sous-plafonner reste jouable ; sur-plafonner
 *   produirait des salons infaisables in-game (lecon Krai).
 * - Rebirth Island : compacte, rapide, SANS vehicule (heritage Alcatraz).
 * - Isolated / Blackout : grandes cartes, 100 joueurs, avec vehicules.
 * - Krai : carte moyenne AVEC vehicules mais 40 joueurs seulement (mode
 *   Resurgence, format Alcatraz - keengamer + r/CallOfDutyMobile). Un salon
 *   de 100 sur Krai est infaisable in-game, d'ou le cap ci-dessous.
 * Le nombre de joueurs est propre a la map : 100 pour les grandes cartes,
 * 40 pour les moyennes (Krai) et compactes (Rebirth Island).
 * resolveMaxPlayers prend le min de mode et de map : un salon solo sur
 * Krai plafonne donc a 40, pas 100.
 */
export const BR_MAPS = {
  isolated: { id: 'isolated', label: 'Isolated', maxPlayers: 100, vehicles: true },
  blackout: { id: 'blackout', label: 'Blackout', maxPlayers: 100, vehicles: true },
  // Verdansk : la carte de la saison en cours. Le cap est une BORNE de
  // securite, pas un fait publie : le libelle le dit explicitement.
  verdansk: { id: 'verdansk', label: 'Verdansk', maxPlayers: 100, vehicles: true, capConfirme: false, hint: "Saison 10 (11/11/2026) : plus de 15 points d'intérêt, Buy Stations et véhicules — cap 100 NON CONFIRMÉ" },
  // Krai = 40 joueurs (Resurgence, format Alcatraz) - corrige le 02/11/2026.
  // hint : info utile affichee au createur (formulaire) et a l'arbitre
  // (detail du salon) - uniquement des faits sources, rien d'invente.
  krai: { id: 'krai', label: 'Krai', maxPlayers: 40, vehicles: true, hint: 'Résurgence format Alcatraz : redéploiement limité, cap 40 joueurs' },
  // Cap 40 plausible (heritage Alcatraz) mais encore NON CONFIRME dans les
  // sources : aucune liste officielle ne fige encore le nombre de joueurs.
  rebirth_island: { id: 'rebirth_island', label: 'Rebirth Island', maxPlayers: 40, vehicles: false, capConfirme: false, hint: 'Résurgence S4 2026 : redéploiement illimité tant que la squad vit — cap 40 NON CONFIRMÉ' },
};
export const BR_MAP_IDS = Object.keys(BR_MAPS);

/**
 * Modes : solo / duo / squad. `teamSize` = joueurs par equipe.
 * `maxPlayers` = plafond ABSOLU du salon. Pour les petites teams on garde le
 * plafond demande (solo 100, duo 50, squad 25) : au-dela, la partie devient
 * ingérable et le top 5 ne couvre plus que 5% de la cagnotte.
 */
export const BR_MODES = {
  solo: { id: 'solo', label: 'Solo', teamSize: 1, maxPlayers: 100 },
  duo: { id: 'duo', label: 'Duo', teamSize: 2, maxPlayers: 50 },
  squad: { id: 'squad', label: 'Squad', teamSize: 4, maxPlayers: 25 },
};
export const BR_MODE_IDS = Object.keys(BR_MODES);

/** Variantes de classement final, choisies par le createur du salon. */
export const BR_RANKING_MODES = {
  /** Ordre d'elimination pur : le dernier vivant est 1er. */
  survie: { id: 'survie', label: 'Survie seule' },
  /** Score type Score Z de la league : survie ponderee + kills. */
  survie_kills: { id: 'survie_kills', label: 'Survie + kills' },
  /** Nombre de kills uniquement (la survie ne compte pas). */
  kills: { id: 'kills', label: 'Kills uniquement' },
};
export const BR_RANKING_MODE_IDS = Object.keys(BR_RANKING_MODES);

/**
 * Variantes de regles IN-GAME du salon : l'arbitre regle ce menu DANS la
 * salle privee CODM au lancement (recherche CODM du 02/11/2026 - fandom,
 * liste "BR practice" : Classic, Blitz, Sniper Challenge, Resurgence,
 * Warfare, Tank Battle, Solid Gold...). Perimetre arbitre du 02/11/2026 :
 * ZOYD ne retient que les quatre jouables en wager (Classic, Blitz, Sniper
 * Challenge, Resurgence).
 * PIEGE : le variant est un CONTRAT AFFICHE, pas un comportement du moteur :
 * le plafond de joueurs reste propre a la carte (Krai 40) et le reglement
 * n'en depend pas. C'est l'info a regler dans la salle CODM, capture
 * d'ecran a l'appui.
 * `detail` : uniquement les faits sources (snipers+pistoles 10 min ;
 * redeploy illimite tant que la squad vit). Rien a sourcer au-dela du
 * libelle pour Classic et Blitz : pas de detail invente.
 */
export const BR_VARIANTS = {
  classic: { id: 'classic', label: 'Classic' },
  blitz: { id: 'blitz', label: 'Blitz' },
  sniper: { id: 'sniper', label: 'Sniper Challenge', detail: 'Snipers + pistoles, partie de 10 min' },
  resurgence: { id: 'resurgence', label: 'Resurgence', detail: 'Redeploy illimite tant que la squad vit (Rebirth Island + Krai, S4 2026)' },
};
export const BR_VARIANT_IDS = Object.keys(BR_VARIANTS);

/**
 * Repartition par defaut d'un salon. SOMME EXACTEMENT 100 %
 * (40 + 22 + 13 + 12 + 8 + 5). Exportee pour que le formulaire admin
 * propose exactement la meme chose : les deux defauts avaient derive
 * (15/3 ici, 13/5 la-bas), donc l'admin voyait une repartition que le
 * serveur ne proposerait jamais.
 */
export const BR_DEFAULT_PAYOUT = Object.freeze({
  first: 0.4, second: 0.22, third: 0.13, fourth: 0.12, fifth: 0.08, arbiterRate: 0.05,
});

/** Combien de joueurs sont payes. Le reste repart dans la cagnotte (absents). */
export const BR_PRIZED_PLACES = 5;

/** L'arbitre ne peut jamais prendre plus de 5% de la cagnotte. */
export const BR_ARBITER_MAX_RATE = 0.05;

/** Contrainte serveur sur le `maxPlayers` : min(mode, map). */
export const resolveMaxPlayers = (mode, mapId) => {
  const modeCfg = BR_MODES[mode];
  const mapCfg = BR_MAPS[mapId];
  return Math.min(modeCfg.maxPlayers, mapCfg.maxPlayers);
};

/**
 * Normalise un lobby et comble les champs absents.
 * Important : `payout` est conserve explicitement, sinon un rechargement
 * depuis Supabase ferait retomber la repartition a zero.
 */
export const normalizeBrLobby = (lobby) => {
  const mode = BR_MODES[lobby?.mode] ? lobby.mode : 'solo';
  const mapId = BR_MAPS[lobby?.map] ? lobby.map : 'isolated';
  const maxPlayers = resolveMaxPlayers(mode, mapId);
  const players = Array.isArray(lobby?.players) ? lobby.players : [];
  return {
    ...lobby,
    id: lobby?.id || `BR-${Date.now().toString(36).toUpperCase()}`,
    name: String(lobby?.name || `Salon BR ${mapId}`).trim().slice(0, 100),
    mode,
    map: mapId,
    maxPlayers,
    entryFee: roundAmount(Number(lobby?.entryFee) || 0),
    rankingMode: BR_RANKING_MODES[lobby?.rankingMode] ? lobby.rankingMode : 'survie_kills',
    // Variant connu seulement : un champ decharge est NEUTRALISE, PAS
    // remplace - un vieux salon (avant le champ) n'a PAS choisi de variante,
    // en fabriquer un afficherait une regle a laquelle personne n'a consenti.
    variant: BR_VARIANTS[lobby?.variant] ? lobby.variant : undefined,
    payout: {
      first: Number(lobby?.payout?.first ?? BR_DEFAULT_PAYOUT.first),
      second: Number(lobby?.payout?.second ?? BR_DEFAULT_PAYOUT.second),
      third: Number(lobby?.payout?.third ?? BR_DEFAULT_PAYOUT.third),
      fourth: Number(lobby?.payout?.fourth ?? BR_DEFAULT_PAYOUT.fourth),
      fifth: Number(lobby?.payout?.fifth ?? BR_DEFAULT_PAYOUT.fifth),
      arbiterRate: Number(lobby?.payout?.arbiterRate ?? BR_DEFAULT_PAYOUT.arbiterRate),
    },
    status: lobby?.status || 'scheduled',
    scheduledAt: lobby?.scheduledAt || null,
    startedAt: lobby?.startedAt || null,
    finishedAt: lobby?.finishedAt || null,
    players,
    teams: Array.isArray(lobby?.teams) ? lobby.teams : [],
    pot: roundAmount(Number(lobby?.pot) || 0),
    prizePool: roundAmount(Number(lobby?.prizePool) || 0),
    notes: String(lobby?.notes || '').slice(0, 500),
    creatorId: lobby?.creatorId || null,
    createdAt: lobby?.createdAt || getNow(),
    updatedAt: lobby?.updatedAt || getNow(),
  };
};

export const normalizeBrLobbyCollection = (lobbies) =>
  (Array.isArray(lobbies) ? lobbies : []).map(normalizeBrLobby);

/**
 * Valide la repartition de la cagnotte.
 *
 * Le serveur refuse une repartition qui ne somme pas a 100% : une cagnotte mal
 * repartie est soit duilet cree (somme < 100), soit de l'argent cree de nulle
 * part (somme > 100). L'arbitre est plafonne a 5%.
 */
export const validateBrPayout = (payout) => {
  const first = Number(payout?.first);
  const second = Number(payout?.second);
  const third = Number(payout?.third);
  const fourth = Number(payout?.fourth);
  const fifth = Number(payout?.fifth);
  const arbiterRate = Number(payout?.arbiterRate);

  const fields = { first, second, third, fourth, fifth, arbiterRate };
  for (const [name, value] of Object.entries(fields)) {
    if (!Number.isFinite(value) || value < 0) {
      throw makeError('INVALID_PAYOUT', `Repartition invalide : ${name}.`);
    }
  }
  if (arbiterRate > BR_ARBITER_MAX_RATE + 1e-9) {
    throw makeError(
      'INVALID_PAYOUT',
      `Commission arbitre plafonnee a ${BR_ARBITER_MAX_RATE * 100} %.`,
    );
  }
  const total = first + second + third + fourth + fifth + arbiterRate;
  if (Math.abs(total - 1) > 1e-6) {
    throw makeError(
      'INVALID_PAYOUT',
      `La repartition doit sommer a 100 % (recu : ${Math.round(total * 1000) / 10} %).`,
    );
  }
  // Les places doivent etre decroissantes : payer plus le 5e que le 1er
  // pousserait le joueur a vouloir etre 5e.
  if (!(first >= second && second >= third && third >= fourth && fourth >= fifth)) {
    throw makeError('INVALID_PAYOUT', 'Les parts doivent être décroissantes du 1er au 5e.');
  }
  return { first, second, third, fourth, fifth, arbiterRate };
};
