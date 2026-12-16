/**
 * server/persistence-export.mjs - Export pagine de l'historique des matchs.
 */
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';

const log = createLogger('persistence');

export const exportMatchHistory = async ({ from, to } = {}) => {
  // Mode memoire : on le DIT. Un historique vide sans explication se lirait
  // comme « aucun match joue sur la periode ».
  if (!supabase) return { ok: true, matches: [], total: 0, degraded: true };

  const debut = from ? new Date(from).getTime() : null;
  const fin = to ? new Date(to).getTime() + 86_399_999 : null;

  // P2 C2 (audit-3) : le select etait lu SANS pagination — PostgREST plafonne
  // chaque reponse a 1000 lignes SANS erreur : l'export omettait les plus
  // anciens silencieusement (exactement ce que le commentaire ci-dessus veut
  // eviter). Boucle paginee identique au chargement des users (fetchAllRows,
  // PAGE_SIZE 1000, garde anti-boucle).
  const PAGE_SIZE = 1000;
  const rowsLues = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('state_snapshots')
      .select('entity_id, payload, updated_at')
      .eq('kind', 'matches')
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      log.error('Erreur d\'export de l\'historique des matchs', { message: error.message, code: error.code });
      return { ok: false, matches: [], total: 0 };
    }
    if (!data || data.length === 0) break;
    rowsLues.push(...data);
    if (data.length < PAGE_SIZE) break;
    // Garde-fou : evite une boucle infinie si l'API ignore `range`.
    if (rowsLues.length > 200_000) {
      log.error('Pagination de l\'export interrompue — table suspicieusement grande', { rows: rowsLues.length });
      break;
    }
  }

  const debutMs = Number.isFinite(debut) ? debut : null;
  const finMs = Number.isFinite(fin) ? fin : null;

  const matches = rowsLues
    .map((row) => (row.payload && typeof row.payload === 'object' ? row.payload : null))
    .filter(Boolean)
    .filter((match) => {
      // `finishedAt` decrit l evenement de jeu ; a defaut `createdAt` evite
      // de perdre un match archive jamais cloture.
      const brut = match.finishedAt || match.createdAt || match.scheduledAt;
      if (!brut) return false;
      const ts = new Date(brut).getTime();
      if (!Number.isFinite(ts)) return false;
      if (debutMs !== null && ts < debutMs) return false;
      if (finMs !== null && ts > finMs) return false;
      return true;
    })
    // Recent d abord : un export qu on ouvre doit commencer par le plus recent.
    .sort((a, b) => new Date(b.finishedAt || b.createdAt || 0).getTime() - new Date(a.finishedAt || a.createdAt || 0).getTime());

  return { ok: true, matches, total: matches.length };
};
