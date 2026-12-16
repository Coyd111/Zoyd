/**
 * server/tournament-bracket.mjs - Horaires, tableau, byes et placements.
 * Module sans I/O, wallet ou payout. Le moteur historique conserve les routes
 * metier, les inscriptions et le settlement.
 */
import { getNow } from './utils.mjs';

const getBracketSize = (entriesCount) => {
  let size = 2;
  while (size < entriesCount) size *= 2;
  return size;
};

export const normalizePlayableDate = (date) => {
  const next = new Date(date);
  if (next.getHours() >= 0 && next.getHours() < 7) {
    next.setHours(7, 0, 0, 0);
  }
  return next;
};

const addPlayableMinutes = (isoDate, minutes) => {
  const next = new Date(isoDate);
  next.setMinutes(next.getMinutes() + minutes);
  if (next.getHours() >= 0 && next.getHours() < 7) {
    next.setHours(7, 0, 0, 0);
  }
  return next.toISOString();
};

const getMatchKey = (bracketType, round, position) => `${bracketType}:${round}:${position}`;

const setMatchField = (matches, matchId, field, entryId) =>
  matches.map((match) =>
    match.id === matchId
      ? {
          ...match,
          [field]: entryId,
          updatedAt: getNow(),
        }
      : match
  );

const scheduleMatches = (mainRounds, bracketSize, tournamentId, startsAt, arbitersNeeded) => {
  const matches = [];
  let roundCursor = normalizePlayableDate(new Date(startsAt)).toISOString();

  for (let round = 1; round <= mainRounds; round += 1) {
    const matchesInRound = bracketSize / 2 ** round;
    for (let index = 0; index < matchesInRound; index += 1) {
      const batchIndex = Math.floor(index / arbitersNeeded);
      const arbiterSlot = (index % arbitersNeeded) + 1;
      matches.push({
        id: `TM-${tournamentId}-${getMatchKey('main', round, index + 1)}`,
        tournamentId,
        bracketType: 'main',
        round,
        position: index + 1,
        status: 'pending',
        scheduledAt: addPlayableMinutes(roundCursor, batchIndex * 50),
        arbiterSlot,
        updatedAt: getNow(),
      });
    }

    const roundBatches = Math.ceil(matchesInRound / arbitersNeeded);
    roundCursor = addPlayableMinutes(roundCursor, roundBatches * 50 + 25);
  }

  if (mainRounds >= 2) {
    const finalMatch = matches.find((match) => match.bracketType === 'main' && match.round === mainRounds);
    matches.push({
      id: `TM-${tournamentId}-${getMatchKey('third_place', mainRounds + 1, 1)}`,
      tournamentId,
      bracketType: 'third_place',
      round: mainRounds + 1,
      position: 1,
      status: 'pending',
      scheduledAt: finalMatch
        ? arbitersNeeded === 2
          ? finalMatch.scheduledAt
          : addPlayableMinutes(finalMatch.scheduledAt || roundCursor, 50)
        : roundCursor,
      arbiterSlot: arbitersNeeded === 2 ? 2 : 1,
      updatedAt: getNow(),
    });
  }

  return matches;
};

const getSourceMatch = (matches, bracketType, round, position) =>
  matches.find((match) => match.bracketType === bracketType && match.round === round && match.position === position);

const getNextMainMatchMeta = (match, mainRounds) => {
  if (match.bracketType !== 'main' || match.round >= mainRounds) return null;
  return {
    round: match.round + 1,
    position: Math.ceil(match.position / 2),
    field: match.position % 2 === 1 ? 'entryAId' : 'entryBId',
  };
};

/**
 * P5 C1 (audit-3) : les gagnants de bye doivent traverser le tableau.
 *
 * `getFeederMeta` decrit le match source qui alimente une case donnee. Pour
 * le bracket principal : le VAINQUEUR du match precedent (position 2P-1 pour
 * la case A, 2P pour la case B - mapping inverse de `getNextMainMatchMeta`).
 * Pour la petite finale : le PERDANT de la demi-finale (round mainRounds-1).
 * L'ancien code cherchait le feeder du bronze au round `mainRounds`
 * (inexistant : le bracket principal s'arrete a `mainRounds`) et le bronze
 * s'auto-avancait des qu'une seule demi-finale etait jouee.
 */
const getFeederMeta = (match, field, mainRounds) => {
  if (match.bracketType === 'third_place') {
    if (mainRounds < 2) return null;
    return {
      bracketType: 'main',
      round: mainRounds - 1,
      position: field === 'entryAId' ? 1 : 2,
      participant: 'loser',
    };
  }
  if (match.round <= 1 || match.round > mainRounds) return null;
  return {
    bracketType: 'main',
    round: match.round - 1,
    position: field === 'entryAId' ? match.position * 2 - 1 : match.position * 2,
    participant: 'winner',
  };
};

/**
 * La case sera-t-elle un jour remplie ? `false` n'est retourne que si on peut
 * le PROUVER (source inexistant, ou source qui ne produira jamais le
 * participant attendu) : dans le doute, on attend un vrai resultat - c'est
 * ce qui empeche le bracket de s'auto-trancher pendant les cascades de byes.
 */
const willFillField = (matches, match, field, mainRounds) => {
  if (match[field]) return true;
  const feederMeta = getFeederMeta(match, field, mainRounds);
  if (!feederMeta) return false;
  const feederMatch = getSourceMatch(matches, feederMeta.bracketType, feederMeta.round, feederMeta.position);
  if (!feederMatch) return false;
  if (feederMeta.participant === 'winner') {
    if (feederMatch.winnerEntryId) return true;
    // Le source produira un vainqueur des qu'il aura au moins un entrant
    // (resultat reel a deux entrants, ou walkover a un seul). Zero entrant :
    // le source lui-meme doit pouvoir en recevoir un pour prouver l'espoir.
    if (feederMatch.entryAId || feederMatch.entryBId) return true;
    return (
      willFillField(matches, feederMatch, 'entryAId', mainRounds) ||
      willFillField(matches, feederMatch, 'entryBId', mainRounds)
    );
  }
  // Petite finale : il faut un PERDANT, donc un resultat REEL (les deux
  // cases du source remplies). Un walkover du source ne produit pas de
  // perdant : la case du bronze restera vide pour jamais.
  return (
    willFillField(matches, feederMatch, 'entryAId', mainRounds) &&
    willFillField(matches, feederMatch, 'entryBId', mainRounds)
  );
};

/**
 * Walkover legitime : exactement un entrant, et la case vide ne sera JAMAIS
 * remplie. Round 1 : la case vide n'a aucun source (seed absent) => bye.
 */
const shouldAutoAdvance = (match, matches, mainRounds) => {
  const hasA = !!match.entryAId;
  const hasB = !!match.entryBId;
  if (hasA === hasB) return false;
  return !willFillField(matches, match, hasA ? 'entryBId' : 'entryAId', mainRounds);
};

const placeWinner = (matches, match, mainRounds, winnerEntryId) => {
  const nextMeta = getNextMainMatchMeta(match, mainRounds);
  if (!nextMeta) return matches;
  const nextMatch = getSourceMatch(matches, 'main', nextMeta.round, nextMeta.position);
  if (!nextMatch) return matches;
  return setMatchField(matches, nextMatch.id, nextMeta.field, winnerEntryId);
};

const placeSemifinalLoser = (matches, match, mainRounds, loserEntryId) => {
  if (!loserEntryId || mainRounds < 2 || match.bracketType !== 'main' || match.round !== mainRounds - 1) {
    return matches;
  }
  const bronzeMatch = matches.find((entry) => entry.bracketType === 'third_place');
  if (!bronzeMatch) return matches;
  return setMatchField(matches, bronzeMatch.id, match.position === 1 ? 'entryAId' : 'entryBId', loserEntryId);
};

/**
 * Passe de reparation (audit-3 P5 C1) : les tournois legacy demarres avec
 * l'ancien bug portent des placements PERDUS (vainqueur de bye jamais pose,
 * perdant de demi-finale jamais pose). Tout match source deja fini doit
 * alimenter sa case cible si celle-ci est encore vide. Gardes
 * anti-ecrasement (case occupee, match cible fini) et anti-doublon (l'entree
 * est deja dans le match cible).
 */
const repairMissingPlacements = (matches, mainRounds) => {
  let nextMatches = matches;
  for (const match of matches) {
    if (match.bracketType !== 'main' || match.status !== 'finished' || !match.winnerEntryId) continue;

    const nextMeta = getNextMainMatchMeta(match, mainRounds);
    if (nextMeta) {
      const nextMatch = getSourceMatch(nextMatches, 'main', nextMeta.round, nextMeta.position);
      const occupied =
        !nextMatch ||
        nextMatch[nextMeta.field] ||
        nextMatch.winnerEntryId ||
        nextMatch.status === 'finished' ||
        nextMatch.entryAId === match.winnerEntryId ||
        nextMatch.entryBId === match.winnerEntryId;
      if (!occupied) {
        nextMatches = setMatchField(nextMatches, nextMatch.id, nextMeta.field, match.winnerEntryId);
      }
    }

    if (mainRounds >= 2 && match.round === mainRounds - 1) {
      const loserEntryId = match.winnerEntryId === match.entryAId ? match.entryBId : match.entryAId;
      const bronzeMatch = nextMatches.find((entry) => entry.bracketType === 'third_place');
      const field = match.position === 1 ? 'entryAId' : 'entryBId';
      const occupied =
        !bronzeMatch ||
        !loserEntryId ||
        bronzeMatch[field] ||
        bronzeMatch.winnerEntryId ||
        bronzeMatch.status === 'finished';
      if (!occupied) {
        nextMatches = setMatchField(nextMatches, bronzeMatch.id, field, loserEntryId);
      }
    }
  }
  return nextMatches;
};

/**
 * Un walkover applique au TABLEAU COMPLET (hors `map`, comme
 * `advanceTournament`) : le gagnant du bye est pose dans le tour suivant et
 * survit a la reconstruction. Un seul walkover par iteration de
 * `normalizeMatches` : la cascade (bye round 1 -> walkover round 2 -> ...)
 * converge iteration apres iteration.
 */
const applyAutoAdvance = (matches, match, mainRounds) => {
  const winnerEntryId = match.entryAId || match.entryBId;
  if (!winnerEntryId) return matches;
  const nextMatches = matches.map((entry) =>
    entry.id === match.id
      ? {
          ...entry,
          winnerEntryId,
          loserEntryId: undefined,
          scoreA: entry.entryAId ? 1 : 0,
          scoreB: entry.entryBId ? 1 : 0,
          notes: 'Auto avance via bye',
          status: 'finished',
          updatedAt: getNow(),
        }
      : entry
  );
  return placeWinner(nextMatches, match, mainRounds, winnerEntryId);
};

/**
 * Reconstruction du tableau en trois passes (audit-3 P5 C1) :
 * 1. reparation des placements perdus (tournois legacy) ;
 * 2. UN walkover par iteration, applique au tableau complet - la cascade de
 *    byes converge iteration apres iteration, chaque walkover clot
 *    definitivement son match (gain de `winnerEntryId` monotone) ;
 * 3. statuts purs : `ready` des que les deux entrants sont presents,
 *    `pending` sinon.
 * Les placements ne sont JAMAIS poses dans une callback de `map` : la
 * reconstruction du tour ecraserait la mutation.
 */
const normalizeMatches = (matches, mainRounds) => {
  let nextMatches = matches.map((match) => ({ ...match }));

  for (;;) {
    nextMatches = repairMissingPlacements(nextMatches, mainRounds);

    const walkoverMatch = nextMatches.find(
      (match) =>
        match.status !== 'live' &&
        !match.winnerEntryId &&
        shouldAutoAdvance(match, nextMatches, mainRounds)
    );
    if (!walkoverMatch) break;
    nextMatches = applyAutoAdvance(nextMatches, walkoverMatch, mainRounds);
  }

  return nextMatches.map((match) => {
    if (match.status === 'live' || match.winnerEntryId) return match;
    const status = match.entryAId && match.entryBId ? 'ready' : 'pending';
    if (match.status === status) return match;
    return { ...match, status, updatedAt: getNow() };
  });
};

const finalizeTournamentPlacements = (tournament) => {
  const finalMatch = tournament.matches.find(
    (match) => match.bracketType === 'main' && match.round === tournament.mainRounds && match.position === 1
  );
  if (!finalMatch?.winnerEntryId) return tournament;

  const finalistLoser =
    finalMatch.entryAId === finalMatch.winnerEntryId ? finalMatch.entryBId : finalMatch.entryAId;
  const bronzeMatch = tournament.matches.find((match) => match.bracketType === 'third_place');
  const thirdPlaceId = bronzeMatch?.winnerEntryId;

  const entries = tournament.entries.map((entry) => {
    if (entry.id === finalMatch.winnerEntryId) {
      return { ...entry, finalPlacement: 1 };
    }
    if (entry.id === finalistLoser) {
      return { ...entry, finalPlacement: 2 };
    }
    if (entry.id === thirdPlaceId) {
      return { ...entry, finalPlacement: 3 };
    }
    return entry;
  });

  return {
    ...tournament,
    entries,
    status: 'completed',
    finishedAt: getNow(),
    updatedAt: getNow(),
  };
};

const isTournamentComplete = (tournament) => {
  const finalMatch = tournament.matches.find(
    (match) => match.bracketType === 'main' && match.round === tournament.mainRounds && match.position === 1
  );
  if (!finalMatch || finalMatch.status !== 'finished' || !finalMatch.winnerEntryId) return false;

  const bronzeMatch = tournament.matches.find((match) => match.bracketType === 'third_place');
  if (!bronzeMatch) return true;
  return bronzeMatch.status === 'finished' && !!bronzeMatch.winnerEntryId;
};

export const buildBracket = (tournament) => {
  const bracketSize = getBracketSize(tournament.entries.length);
  const mainRounds = Math.log2(bracketSize);
  const seededEntries = [...tournament.entries].sort((a, b) => a.seed - b.seed);
  const matches = scheduleMatches(mainRounds, bracketSize, tournament.id, tournament.startsAt, tournament.arbitersNeeded);

  const roundOneMatches = matches.filter((match) => match.bracketType === 'main' && match.round === 1);
  let hydratedMatches = matches;

  roundOneMatches.forEach((match, index) => {
    const entryAId = seededEntries[index * 2]?.id;
    const entryBId = seededEntries[index * 2 + 1]?.id;
    hydratedMatches = hydratedMatches.map((entry) =>
      entry.id === match.id
        ? {
            ...entry,
            entryAId,
            entryBId,
            updatedAt: getNow(),
          }
        : entry
    );
  });

  return {
    matches: normalizeMatches(hydratedMatches, mainRounds),
    mainRounds,
  };
};

export const advanceTournament = (tournament, matchId, winnerEntryId, scoreA, scoreB, notes) => {
  const match = tournament.matches.find((entry) => entry.id === matchId);
  if (!match || !match.entryAId || !match.entryBId) return tournament;

  const loserEntryId = match.entryAId === winnerEntryId ? match.entryBId : match.entryAId;
  let matches = tournament.matches.map((entry) =>
    entry.id === matchId
      ? {
          ...entry,
          winnerEntryId,
          loserEntryId,
          scoreA,
          scoreB,
          status: 'finished',
          notes,
          updatedAt: getNow(),
        }
      : entry
  );

  matches = placeWinner(matches, match, tournament.mainRounds, winnerEntryId);
  matches = placeSemifinalLoser(matches, match, tournament.mainRounds, loserEntryId);
  matches = normalizeMatches(matches, tournament.mainRounds);

  const entries = tournament.entries.map((entry) => {
    if (entry.id === winnerEntryId) {
      return { ...entry, wins: Number(entry.wins || 0) + 1 };
    }
    if (entry.id === loserEntryId) {
      return {
        ...entry,
        losses: Number(entry.losses || 0) + 1,
        eliminatedAtRound: match.round,
      };
    }
    return entry;
  });

  const nextTournament = {
    ...tournament,
    matches,
    entries,
    updatedAt: getNow(),
  };

  return isTournamentComplete(nextTournament) ? finalizeTournamentPlacements(nextTournament) : nextTournament;
};
