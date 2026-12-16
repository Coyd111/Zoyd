/**
 * server/routes/admin-cron-leases.mjs - Historique durable des baux de cron.
 *
 * La table `cron_leases` ne garde que le bail COURANT : la ligne est
 * supprimee a la fin de chaque job. Entre deux jobs, elle est VIDE — le
 * comportement correct, mais cela veut dire qu'il n existe AUCUN endroit
 * ou constater qu un job a tourne SANS protection multi-instance.
 *
 * C est ce qui s est produit en production apres le deploiement du bail :
 * chaque INSERT echouait sur un BIGINT, donc le bail n etait JAMAIS pris,
 * et rien ne le montrait. Cette route donne l historique : les tentatives
 * refusees (`acquired: false`) prouvent qu une AUTRE instance detenait le
 * job, et les tentatives sans bail marquent un job execute sans
 * protection.
 *
 * 2FA obligatoire : la route expose l identite des instances (topologie
 * du deploiement).
 *
 * La route est un GET STRICT. Toute autre methode est refusee ICI, et
 * non laissee tomber au routeur : sans cette garde, la route renvoie
 * `true` sans repondre, et l appelant recoit un 200 au corps vide —
 * l appelant croit avoir reussi. (En production, le routeur finit par
 * repondre 404, mais l ecart entre les deux comportement est exactement
 * le genre de piege qu un test de bout en bout revele.)
 */
import { rateLimitGuard, getClientIp, getPeerAddress } from '../rate-limiter.mjs';
import { requireAdmin2fa } from '../admin-totp.mjs';
import { respondJson, parseQueryParams } from '../http-utils.mjs';
import { supabase } from '../supabase.mjs';
// Compteurs vifs du bail de cron (ils repartent a zero au redemarrage de
// l instance ; l historique durable, lui, survit).
import { getCronLeaseCounters, isCronLeaseTableAvailable } from '../cron-lease.mjs';
import { createLogger } from '../logger.mjs';

const log = createLogger('admin-routes');

/** GET /api/admin/cron-leases — audit en lecture seule, 2FA obligatoire. */
export const handleAdminCronLeasesRead = async ({ req, res, pathname }) => {
  if (pathname === '/api/admin/cron-leases') {
    if (req.method !== 'GET') {
      respondJson(res, 405, {
        ok: false,
        error: 'Méthode non autorisée : cet historique est en lecture seule.',
        code: 'METHOD_NOT_ALLOWED',
      }, req);
      return true;
    }
    if (!rateLimitGuard(res, getClientIp(req), 'admin', getPeerAddress(req))) return true;
    const session = requireAdmin2fa(req, res);
    if (!session) return true;
    try {
      const { limit, offset } = parseQueryParams(req.url);
      const cap = Math.min(Math.max(limit || 100, 1), 500);
      const maintenant = Date.now();
      const depuis = Math.min(
        Math.max(parseInt(new URL(req.url, `http://${req.headers.host}`).searchParams.get('sinceHours') || '24', 10) || 24, 1),
        24 * 30,
      ) * 60 * 60 * 1000;

      // Les evenements sont lus par fenetre temporelle : la table est
      //Retentionnee 30 jours, mais l operateur veut d abord « les 24 dernieres
      // heures ».
      const { data, error } = await supabase
        .from('cron_lease_audit')
        .select('job_name, holder, acquired, reason, acquired_at, duration_ms')
        .gte('acquired_at', maintenant - depuis)
        .order('acquired_at', { ascending: false })
        .range(offset, offset + cap - 1);
      if (error) throw new Error(error.message);

      const evenements = data || [];
      const refuses = evenements.filter((e) => e.acquired === false).length;
      const degrades = evenements.filter(
        (e) => e.acquired === true && e.reason !== 'acquis' && e.reason !== 'repris',
      ).length;

      respondJson(res, 200, {
        ok: true,
        sinceHours: Math.round(depuis / (60 * 60 * 1000)),
        total: evenements.length,
        // `refuses` = une autre instance detenait le job (deux instances
        // actives). `degrades` = job execute SANS protection (table absente
        // ou panne de base). Ce dernier doit rester a ZERO.
        refuses,
        degrades,
        evenements,
        // Les compteurs VIFS de l instance (ils repartent a zero au
        // redemarrage, l historique non).
        compteurs: getCronLeaseCounters(),
        bailTableAvailable: isCronLeaseTableAvailable(),
      }, req);
    } catch (err) {
      log.error('Échec de lecture des baux de cron (admin)', { adminId: session.user.id, error: err.message });
      respondJson(res, 500, { ok: false, error: 'Erreur lors de la lecture de l’historique des bails.', code: 'CRON_LEASES_ERROR' }, req);
    }
    return true;
  }
  return false;
};
