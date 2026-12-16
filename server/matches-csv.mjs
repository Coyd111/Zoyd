/**
 * server/matches-csv.mjs - Export CSV de l'historique financier des matchs.
 * `routes/admin.mjs` reexporte buildMatchesCsv pour preserver sa surface.
 */

/**
 * Cellule CSV.
 *
 * Un pseudo ou une description peut contenir une virgule, un guillemet ou un
 * retour a la ligne. Sans echappement, la ligne se decale et tout l export
 * devient illisible a partir de la premiere virgule parasite — silencieusement.
 *
 * Injection de formule (OWASP CSV) : une cellule qui COMMENCE par `=`, `+`,
 * `@` ou `-` (hors nombre pur) est un operateur pour Excel / Sheets /
 * LibreOffice, evalue a l'ouverture du fichier avec les droits du lecteur.
 * Un pseudo depose a l'avance suffit : l'admin qui ouvre son export financier
 * execute une commande DDE. Mitigation : prefixe apostrophe, le tableur lit
 * la cellule comme du texte, la valeur recoit un caractere visible mais la
 * lecture brute du CSV reste fidele. Les montants (nombres purs) ne sont
 * JAMAIS alters.
 *
 * Le BOM UTF-8 est prefixe : sans lui, Excel casse les accents, et un fichier
 * d'historique ouvert par un non-technique parait corrupt.
 */
const csvCell = (value) => {
  if (value === null || value === undefined) return '';
  const s = String(value);
  const nombrePur = /^[+-]?\d+(?:[.,]\d+)?$/.test(s);
  const neutre = !nombrePur && /^[=+@-]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(neutre) ? `"${neutre.replace(/"/g, '""')}"` : neutre;
};

export const buildMatchesCsv = (matches) => {
  const columns = [
    'id', 'format', 'status', 'createdAt', 'finishedAt', 'scheduledAt',
    'entryFee', 'prizePool', 'zoydFee', 'arbiterFee', 'arbiterFeeReel',
    'pendingArbiterFee', 'creatorPseudo',
    'players', 'winner', 'payouts',
  ];

  const rows = matches.map((match) => {
    // A9 (audit-2) : `match.payouts` est ecrit au fil du reglement par
    // `recordActualPayout` (match-engine). Avant ce correctif, la colonne
    // `payouts` sortait toujours vide — rien n'etait jamais ecrit — et la
    // colonne `arbiterFee` ressortait le montant FIGE a la creation (pot
    // theorique `maxPlayers * entryFee`), alors que le versement prend 2%
    // du pot REELLEMENT verrouille. L'export servait de sauvegarde de
    // l'historique financier : il ne doit pas raconter des montants
    // imaginaires.
    const verses = Array.isArray(match.payouts) ? match.payouts : [];
    const arbiterFeeReel = Number(
      verses
        .filter((paye) => paye?.type === 'arbitration_fee')
        .reduce((sum, paye) => sum + Number(paye?.amount || 0), 0).toFixed(2)
    );
    const payouts = verses
      .map((paye) => `${paye.userId || ''}:${paye.pseudo || ''}:${paye.amount ?? ''}`)
      .join(' | ');
    return [
      match.id,
      match.format,
      match.status,
      match.createdAt,
      match.finishedAt || '',
      match.scheduledAt || '',
      match.entryFee ?? '',
      match.prizePool ?? '',
      match.zoydFee ?? '',
      match.arbiterFee ?? '',
      arbiterFeeReel,
      match.pendingArbiterFee ?? '',
      match.creatorPseudo || '',
      Array.isArray(match.players) ? match.players.map((p) => p?.pseudo || p?.userId || '').join(' | ') : '',
      match.winner ?? '',
      payouts,
    ].map(csvCell).join(',');
  });

  return `\uFEFF${columns.join(',')}\n${rows.join('\n')}\n`;
};
