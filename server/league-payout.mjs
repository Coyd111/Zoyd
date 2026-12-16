/**
 * server/league-payout.mjs - Calcul pur du podium de BR League.
 * Aucune ecriture wallet ou persistance : le settlement reste dans league-engine.
 */
import { roundAmount } from './utils.mjs';

const LEAGUE_REWARD_FIRST = 0.60;
const LEAGUE_REWARD_SECOND = 0.25;

/**
 * Le reglement du podium : 60 / 25 / 15 % du pot.
 *
 * PIEGE : le tiers absorbe le reliquat d arrondi. Les trois parts etaient
 * arrondies INDEPENDAMMENT : leur somme pouvait alors DEPASSER le pot.
 * Mesure : sur 200 000 pots, 18 % etaient sur-distribues de 0,01 ZC — de la
 * monnai creee, dans le code de l argent.
 *
 * Le cas est REEL, pas theorique : le tarif de la ligue est modifiable par
 * l administration (jusqu a 500 ZC, avec des centimes). Un tarif a 12,50 ZC
 * sur 3 inscrits donne un pot de 37,50 ZC, reparti en 22,50 + 9,38 + 5,63
 * = 37,51 ZC : 0,01 ZC de plus que la cagnotte recue.
 *
 * Les trois autres moteurs absorment deja le reliquat, chacun a sa maniere :
 * le premier gagnant (match), le 3e (tournoi), le dernier classe (BR).
 * La ligue etait le seul des quatre a ne pas le faire.
 *
 * @param {number} totalPool - Cagnotte totale
 * @returns {{ gross: number, first: number, second: number, third: number }}
 */
export const buildLeaguePayout = (totalPool) => {
  const gross = roundAmount(totalPool);
  const first = roundAmount(gross * LEAGUE_REWARD_FIRST);
  const second = roundAmount(gross * LEAGUE_REWARD_SECOND);
  // Le tiers absorbe le reliquat : la somme des trois parts est alors
  // EXACTEMENT le pot (aucun ZC cree, aucun ZC detruit).
  const third = roundAmount(gross - first - second);
  return {
    gross,
    first,
    second,
    third,
  };
};
