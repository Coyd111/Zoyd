/**
 * server/match-helpers.mjs - Helpers de roster, rang et projections de match.
 * Aucune mutation wallet, settlement ou derivation de statut : ces derniers
 * restent dans match-engine.mjs. La lecture des reservations conserve le meme
 * contrat que getLockedPot historique.
 */
import { getUserById } from './persistence.mjs';
import { roundAmount } from './utils.mjs';

export const getTeamSize = (format) => parseInt(format.split('VS')[0], 10);
export const getSquadLabel = (team) => (team === 0 ? 'Squad Alpha' : 'Squad Bravo');

/** Commission d'arbitrage (part de l'arbitre sur la cagnotte). */
export const ARBITER_FEE_RATE = 0.02;

/**
 * Cagnotte RÉELLEMENT verrouillée par les joueurs du match.
 * Source de vérité = les réservations wallet (lockedEntries), pas match.prizePool
 * (calculé sur maxPlayers à la création). Sans ça, un match à roster incomplet
 * distribue un pot fantôme : le joueur créait de la monnaie.
 * @param {object} match
 * @returns {number} somme des montants effectivement bloqués
 */
export const getLockedPot = (match) => {
  let total = 0;
  for (const player of match.players || []) {
    const user = getUserById(player.userId);
    const reservation = user?.wallet?.lockedEntries?.[match.id];
    if (reservation?.amount > 0) total += reservation.amount;
  }
  return roundAmount(total);
};

/**
 * Projection de partage du pot, sur la cagnotte REELLEMENT verrouillee.
 * Les matchs sans reservation (donc pot = 0) retombent sur `prizePool`
 * pour que l'UI admin affiche une estimation, mais la base reste la meme
 * que celle utilisee par `applyResultSettlement`.
 */
export const getProjectedPayouts = (match) => {
  const lockedPot = getLockedPot(match);
  // A9 (audit-2) : un match deja regle annonce ce qu'il a REELLEMENT verse
  // (`match.payouts`, ecrit au fil du versement par `recordActualPayout`),
  // plus la projection theorique. Apres payement les reservations sont
  // liberees : `lockedPot` retombe a 0 et l'ancien chemin sortait alors un
  // `basis` = `match.prizePool` (pot THEORIQUE de la creation, calcule sur
  // maxPlayers) - le profil public d'un match a roster incomplet affichait
  // des gains qui n'avaient jamais ete verses.
  const encaisses = Array.isArray(match.payouts) ? match.payouts : [];
  if (encaisses.length > 0) {
    const partsGagnants = encaisses.filter((entry) => entry?.type === 'prize_win');
    const totalGagnants = roundAmount(partsGagnants.reduce((sum, entry) => sum + Number(entry?.amount || 0), 0));
    const arbitreReel = roundAmount(
      encaisses
        .filter((entry) => entry?.type === 'arbitration_fee')
        .reduce((sum, entry) => sum + Number(entry?.amount || 0), 0)
    );
    return {
      basis: roundAmount(totalGagnants + arbitreReel),
      locked: lockedPot > 0,
      arbiterFee: arbitreReel,
      winner: totalGagnants,
      perWinner: partsGagnants.length > 0 ? roundAmount(totalGagnants / partsGagnants.length) : 0,
    };
  }
  const basis = lockedPot > 0 ? lockedPot : Number(match.prizePool || 0);
  const arbiterFee = match.arbiter?.userId ? roundAmount(basis * ARBITER_FEE_RATE) : 0;
  const winner = Math.max(0, roundAmount(basis - arbiterFee));

  // Part par joueur GAGNANT.
  //
  // Le nombre de gagnants n'est connu qu'une fois le resultat soumis. Avant,
  // c'est la TAILLE D'EQUIPE qui le determine : l'equipe gagnante en compte
  // exactement `teamSize`. Le repli (moitie du roster) couvre les matchs
  // anciens, dont la taille d'equipe n'est pas toujours renseignee.
  //
  // Diviser par le nombre TOTAL de joueurs donnait une part deux fois trop
  // petite en 1v1 - la moitie du pot au lieu du pot entier - et en 2v2, la
  // moitie de la part reelle. Pire : la valeur erronee etait FIGEE par un
  // test, donc la correction aurait passe pour une regression.
  const joueurs = match.players || [];
  const gagnants = match.result && match.result.winnerTeam !== undefined && match.result.winnerTeam !== null
    ? joueurs.filter((p) => p.team === match.result.winnerTeam).length
    : (match.teamSize || Math.max(1, Math.ceil(joueurs.length / 2)));

  return {
    basis: roundAmount(basis),
    locked: lockedPot > 0,
    arbiterFee,
    winner,
    perWinner: gagnants > 0 ? roundAmount(winner / gagnants) : 0,
  };
};

export const getPreferredTeam = (match, preferredTeam) => {
  const team0Count = match.players.filter((player) => player.team === 0).length;
  const team1Count = match.players.filter((player) => player.team === 1).length;

  if (preferredTeam === 0 && team0Count < match.teamSize) return 0;
  if (preferredTeam === 1 && team1Count < match.teamSize) return 1;
  if (team0Count <= team1Count && team0Count < match.teamSize) return 0;
  if (team1Count < match.teamSize) return 1;
  return null;
};

export const getRankFromElo = (elo) => {
  if (elo < 1200) return 'Bronze';
  if (elo < 1400) return 'Silver';
  if (elo < 1600) return 'Gold';
  if (elo < 1800) return 'Platinum';
  if (elo < 2000) return 'Diamond';
  return 'Master';
};
