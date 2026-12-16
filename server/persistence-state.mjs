/**
 * server/persistence-state.mjs - Collections d'etat et OCC des snapshots.
 * Les Maps et revisions ont ici leur unique proprietaire, sans import de facade.
 */
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';
import { getNow, makeError } from './utils.mjs';
import { OCC_CONFLIT, OCC_ECHEC, OCC_OK } from './persistence-occ.mjs';
import { sbInsert, sbUpsert } from './persistence-supabase.mjs';

const log = createLogger('persistence');
const memoryStateSnapshots = new Map();
const memoryStateByKind = new Map();
const memoryStateRevisions = new Map();
const memoryStateEvictions = new Map();
let stateRevisionSupported = null;
const MAX_STATE_PER_KIND = 10000;
let reloadInProgress = false;
let stateTrusted = !supabase;
let stateLoadError = null;
let onStateWriteFailure = () => {};

export const configureStateWriteFailureHandler = ({ markStateWriteFailure }) => {
  onStateWriteFailure = markStateWriteFailure;
};

export const isReloadInProgress = () => reloadInProgress;
export const setReloadInProgress = (valeur) => { reloadInProgress = Boolean(valeur); };
export const isStateTrusted = () => stateTrusted;
export const setStateTrustedPourTest = (valeur) => { stateTrusted = Boolean(valeur); };
export const getStateLoadError = () => stateLoadError;
export const setStateLoadError = (valeur) => { stateLoadError = valeur; };
export const getStateRevisionSupported = () => stateRevisionSupported;
export const getSnapshotsInMemoryCount = () => memoryStateSnapshots.size;
export const getStateRevisions = () => memoryStateRevisions;
export const getStateEvictions = () => memoryStateEvictions;
export const getStateCollectionCounts = () => Object.fromEntries(
  [...memoryStateByKind].map(([kind, values]) => [kind, values.size]),
);

export const hydrateStateSnapshots = (snapshots) => {
  for (const snap of snapshots) {
    memoryStateSnapshots.set(`${snap.kind}:${snap.entity_id}`, snap.payload);
    if (!memoryStateByKind.has(snap.kind)) memoryStateByKind.set(snap.kind, new Map());
    memoryStateByKind.get(snap.kind).set(snap.entity_id, snap.payload);
    const rv = Number(snap.revision);
    memoryStateRevisions.set(`${snap.kind}:${snap.entity_id}`, Number.isFinite(rv) ? rv : 0);
  }
};

export const clearStateCollections = () => {
  memoryStateSnapshots.clear();
  memoryStateByKind.clear();
  memoryStateEvictions.clear();
  memoryStateRevisions.clear();
};

export const occStateSupporte = async () => {
  if (stateRevisionSupported !== null) return stateRevisionSupported;
  if (!supabase) { stateRevisionSupported = false; return false; }
  try {
    const { error } = await supabase.from('state_snapshots').select('kind,entity_id,revision').limit(1);
    stateRevisionSupported = !error;
  } catch {
    stateRevisionSupported = false;
  }
  if (!stateRevisionSupported) {
    log.warn(
      'Colonne state_snapshots.revision absente : écritures inconditionnelles (fenêtre multi-instance ouverte sur les collections)',
      { attendu: 'voir supabase/migrate-state-revision.sql' },
    );
  }
  return stateRevisionSupported;
};

/** Test hook : force l'état de la sonde collections (`null` pour re-sonder). */
export const setStateRevisionSupportedPourTest = (valeur) => { stateRevisionSupported = valeur; };

/**
 * Écriture conditionnelle d'un snapshot : ne touche la ligne que si sa
 * révision est toujours celle observée. 0 ligne = conflit (une autre
 * instance a écrit), 1 ligne = succès.
 */
const ecrireStateEntitySiRevision = async (kind, entityId, revisionObservee, payload) => {
  const { data, error } = await supabase
    .from('state_snapshots')
    .update({ payload, revision: revisionObservee + 1, updated_at: getNow() })
    .eq('kind', kind)
    .eq('entity_id', entityId)
    .eq('revision', revisionObservee)
    .select('entity_id');
  if (error) return OCC_ECHEC;
  const touched = Array.isArray(data) ? data.length : 0;
  return touched === 1 ? OCC_OK : OCC_CONFLIT;
};

/**
 * Relit UNE ligne `state_snapshots` (revision + payload).
 *
 * Sert au traitement d un conflit d ecriture : l etat frais de l autre
 * instance doit pouvoir etre ADOPTE, sinon la revision locale n avance
 * jamais et l entite reste definitivement inecrivable.
 *
 * @returns {Promise<{revision: number, payload: object}|null>} null si la
 *   ligne n existe plus (suppression concurrente) ou si la lecture echoue.
 */
const rechargerStateEntity = async (kind, entityId) => {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('state_snapshots')
    .select('revision, payload')
    .eq('kind', kind)
    .eq('entity_id', entityId)
    .limit(1);
  if (error) {
    log.error('Lecture state_snapshots impossible', { kind, entityId, message: error.message });
    return null;
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    revision: Number(row.revision) || 0,
    payload: row.payload,
  };
};

/**
 * Test hook : place un payload arbitraire dans le cache memoire.
 *
 * Sert a reproduire la situation multi-instance ou une instance n'a pas encore
 * recharge les ecritures d'une autre. Sans ca, impossible de tester le cas
 * central de `updateUserAccount` : une ecriture anterieure que la memoire
 * presente encore comme etant l'etat courant.
 *
 * Reserve aux tests : en production, un cache coherent est la regle.
 */

export const replaceStateCollection = async (kind, items) => {
  // Pendant un reload, toute écriture serait écrasée puis perdue : on refuse
  // (503 SERVER_BUSY) pour que l'appelant réessaie après.
  if (reloadInProgress) {
    throw makeError('SERVER_BUSY', 'Rechargement en cours, réessaie dans un instant.');
  }
  // ÉTAT NON FIABLE : des tables n'ont pas pu être chargées. Écrire maintenant
  // reviendrait à supprimer en base tout ce qui manque du batch (donc
  // potentiellement TOUS les matchs/tournois/ligues). On refuse tout.
  if (!stateTrusted) {
    throw makeError(
      'SERVER_BUSY',
      'Base de données indisponible, écriture refusée pour eviter une perte de données.',
    );
  }

  const itemIds = new Set(items.map((item) => item.id));
  if (!memoryStateByKind.has(kind)) memoryStateByKind.set(kind, new Map());
  const kindMap = memoryStateByKind.get(kind);

  // Sauvegarde pour rollback : en cas d'échec d'écriture, l'état mémoire doit
  // revenir à sa valeur d'origine, sinon le prochain appel compare un état
  // « optimiste » à la base et la divergence devient invisible.
  const previousById = new Map(kindMap);
  const previousFlatKeys = new Set(memoryStateSnapshots.keys());
  const previousRevisions = new Map(memoryStateRevisions);
  const rollbackMemory = () => {
    kindMap.clear();
    for (const [id, payload] of previousById) kindMap.set(id, payload);
    // On ne retire QUE les cles du kind courant : `previousFlatKeys` contient
    // TOUTES les entites, tous kinds confondus. Les supprimer toutes laissait
    // le miroir plat incoherent - les kinds tiers disparaisaient de
    // `memoryStateSnapshots` alors que leurs entites restaient vivantes
    // (`snapshotsInMemory` exposait alors un compte faux).
    for (const key of previousFlatKeys) {
      if (key.startsWith(`${kind}:`)) memoryStateSnapshots.delete(key);
    }
    for (const item of items) memoryStateSnapshots.set(`${kind}:${item.id}`, item);
    memoryStateRevisions.clear();
    for (const [k, v] of previousRevisions) memoryStateRevisions.set(k, v);
  };

  // Update memory (both flat and per-kind maps)
  for (const item of items) {
    memoryStateSnapshots.set(`${kind}:${item.id}`, item);
    kindMap.set(item.id, item);
  }

  // Remove stale
  const idsToDelete = [];
  for (const id of kindMap.keys()) {
    if (!itemIds.has(id)) idsToDelete.push(id);
  }
  for (const id of idsToDelete) {
    memoryStateSnapshots.delete(`${kind}:${id}`);
    kindMap.delete(id);
    memoryStateRevisions.delete(`${kind}:${id}`);
  }

  if (!supabase) {
    for (const item of items) {
      const k = `${kind}:${item.id}`;
      memoryStateRevisions.set(k, (previousRevisions.get(k) ?? 0) + 1);
    }
    return;
  }
  // Les IDs évincés doivent aussi disparaître en base, sinon le prochain
  // reload les ressuscite (divergence mémoire/base).
  if (idsToDelete.length > 0) {
    await sbDeleteKindEntities(kind, idsToDelete);
  }
  if (items.length === 0) {
    // Collection vidée : purge totale du kind en base.
    await sbDeleteKindEntities(kind, null);
    return;
  }
  // Sync to Supabase (batch upsert with retry). Quand la colonne
  // `revision` existe, chaque ligne porte la revision de la MEMOIRE + 1.
  // ATTENTION : ce n est PAS « l observee + 1 » - la revision reellement
  // lue en base n est pas consultee ici. Une ecriture en bloc peut donc
  // faire RECULER la revision en base quand une autre instance a ecrit
  // entre temps : le compare-and-swap perd alors sa garantie (un conflit
  // peut etre detecte TROP TARD, apres l ecriture qui l a provoque).
  // C est pourquoi AUCUN chemin d argent n ecrit plus en bloc : les writes
  // passent par `upsertStateEntity`, qui est conditionnel et relit la base.
  const stateSupported = await occStateSupporte();
  const rows = items.map(item => {
    const k = `${kind}:${item.id}`;
    const nextRevision = (previousRevisions.get(k) ?? 0) + 1;
    return {
      kind, entity_id: item.id, payload: item, updated_at: getNow(),
      ...(stateSupported ? { revision: nextRevision } : {}),
    };
  });
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    let upserted = false;
    for (let attempt = 1; attempt <= 3 && !upserted; attempt++) {
      upserted = await sbUpsert('state_snapshots', batch);
      if (!upserted && attempt < 3) {
        const delay = attempt * 1000;
        log.warn(`replaceStateCollection(${kind}) batch ${i} attempt ${attempt} failed — retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    if (!upserted) {
      // FAIL CLOSED. Avalent l'erreur, la route répondait 200 au client alors
      // que la base n'avait rien : au redémarrage le résultat de match
      // 'pending' disparaissait et la cagnotte restait gelée, ou (pire) le
      // règlement était rejoué et créditait deux fois.
      rollbackMemory();
      onStateWriteFailure('ecriture d etat impossible');
      throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
    }
  }
  for (const item of items) {
    const k = `${kind}:${item.id}`;
    memoryStateRevisions.set(k, (previousRevisions.get(k) ?? 0) + 1);
  }
};

/**
 * Delete state_snapshots rows for a kind (optionally restricted to entity ids).
 * @param {string} kind
 * @param {string[]|null} entityIds - null = tout le kind
 */
const sbDeleteKindEntities = async (kind, entityIds) => {
  if (!supabase) return;
  try {
    let q = supabase.from('state_snapshots').delete().eq('kind', kind);
    if (entityIds) q = q.in('entity_id', entityIds);
    const { error } = await q;
    if (error) log.error('Erreur de suppression de state_snapshots', { message: error.message });
  } catch (err) {
    log.error('Erreur de suppression de state_snapshots', { message: err.message });
  }
};

// O(1) per-kind lookup — no full scan needed
/**
 * Get all entities in a state collection by kind. O(1) lookup.
 * @param {string} kind - Collection kind identifier (e.g. "match", "tournament")
 * @returns {object[]} Array of state entities for that kind
 */
export const getStateCollection = (kind) => {
  const kindMap = memoryStateByKind.get(kind);
  if (!kindMap) return [];
  return Array.from(kindMap.values());
};

/**
 * Dettes de reglement, lues dans l'etat en memoire.
 *
 * Le comptage vit ICI, et non dans les moteurs, pour deux raisons : `/api/health`
 * est produit par `persistence`, donc importer les moteurs creerait un cycle ;
 * et c'est de toute facon la MEMOIRE que les crons de reprise relisent — c'est
 * donc l'etat qu'il faut observer, pas une source de verite parallele.
 *
 * `pendingPayouts` = gains non verses. `pendingRefunds` = remboursements non
 * honores. Les deux sont des dettes : de l'argent attendu par un joueur, et les
 * crons les rejouent. `uncollectableRefunds` n'en est pas une.
 *
 * D'ou la separation exigee : voir `splitPendingDebts`.
 */
export const splitPendingDebts = (kind) => {
  let retryable = 0;
  let uncollectable = 0;
  for (const item of getStateCollection(kind)) {
    const payouts = Array.isArray(item?.pendingPayouts) ? item.pendingPayouts.length : 0;
    const refunds = Array.isArray(item?.pendingRefunds) ? item.pendingRefunds.length : 0;
    const abandoned = Array.isArray(item?.uncollectableRefunds) ? item.uncollectableRefunds.length : 0;
    retryable += payouts + refunds;
    uncollectable += abandoned;
  }
  return { retryable, uncollectable, total: retryable + uncollectable };
};

// O(1) single entity lookup
export const getStateEntity = (kind, entityId) => {
  const kindMap = memoryStateByKind.get(kind);
  return kindMap ? kindMap.get(entityId) || null : null;
};

// Upsert a single entity (avoids full collection replacement)
export const upsertStateEntity = async (kind, entity) => {
  // Mêmes verrous que `replaceStateCollection` : écrire pendant un rechargement
  // ou sur un état non fiable produirait une divergence invisible.
  if (reloadInProgress) {
    throw makeError('SERVER_BUSY', 'Rechargement en cours, réessaie dans un instant.');
  }
  if (!stateTrusted) {
    throw makeError(
      'SERVER_BUSY',
      'Base de données indisponible, écriture refusée pour eviter une perte de données.',
    );
  }

  if (!memoryStateByKind.has(kind)) memoryStateByKind.set(kind, new Map());
  const kindMap = memoryStateByKind.get(kind);

  // Plafond mémoire : on évince le plus ancien de la MÉMOIRE seulement.
  //
  // Le code supprimait aussi la ligne en base. C'était une perte sèche : à
  // 10 000 entités d'un kind (matchs, ligues…), l'éviction supprimait
  // définitivement un enregistrement — alors qu'un match porte une cagnotte et
  // un historique de règlement. Entre une divergence mémoire/base sur une
  // entité ancienne et la destruction de données financières, on choisit la
  // divergence, et on la rend visible dans les logs.
  if (kindMap.size >= MAX_STATE_PER_KIND && !kindMap.has(entity.id)) {
    const oldest = kindMap.keys().next().value;
    kindMap.delete(oldest);
    memoryStateSnapshots.delete(`${kind}:${oldest}`);
    // L entite sort de la MEMOIRE, pas de la base : on compte l ecart
    // pour que le controle d integrite ne le confonde pas avec une perte.
    memoryStateEvictions.set(kind, (memoryStateEvictions.get(kind) || 0) + 1);
    log.warn('Entite d\'état evitee de la mémoire (conservee en base)', {
      kind, entityId: oldest, cap: MAX_STATE_PER_KIND,
    });
  }

  // Screenshot mémoire AVANT mutation : si l'écriture en base échoue, l'état
  // doit revenir à sa valeur d'origine (nouvelle -> absente, existante ->
  // valeur précédente), sinon le prochain appel compare un état « optimiste »
  // à la base et la divergence devient invisible.
  const key = `${kind}:${entity.id}`;
  const ancien = kindMap.has(entity.id) ? kindMap.get(entity.id) : null;
  const revisionAncienne = memoryStateRevisions.has(key) ? memoryStateRevisions.get(key) : null;
  kindMap.set(entity.id, entity);
  memoryStateSnapshots.set(key, entity);

  if (supabase) {
    const supported = await occStateSupporte();
    if (supported) {
      // Écriture conditionnelle : ne touche la ligne que si sa révision est
      // toujours celle observée. 0 ligne = une autre instance a écrit ;
      // pour une entité nouvelle (jamais vue), la ligne n'existe pas non
      // plus — on distingue par `ancien` (null = création, sinon conflit).
      const observee = revisionAncienne ?? 0;
      if (ancien !== null || revisionAncienne !== null) {
        const resultat = await ecrireStateEntitySiRevision(kind, entity.id, observee, entity);
        if (resultat === OCC_CONFLIT) {
          // Conflit : une AUTRE instance a ecrit cette entite.
          //
          // On ADOPTE son etat au lieu de restaurer le notre (perime) :
          //  - la memoire servirait sinon une version perimee alors que la
          //    base en tient une plus recente ;
          //  - et surtout, la revision locale n avancant pas, CHAQUE
          //    ecriture ulterieure rejouait le meme compare-and-swap et
          //    echouait : l entite devenait DEFINITIVEMENT inecrivable
          //    depuis cette instance (tout ce qui passe par elle - check-in,
          //    resultat, litige - restait en 409, sans reprise possible).
          //
          // Le rejeu de l appelant repart de l etat FRAIS : le moteur
          // recalcule depuis la memoire, redevenue coherente.
          const frais = await rechargerStateEntity(kind, entity.id);
          if (frais) {
            kindMap.set(entity.id, frais.payload);
            memoryStateSnapshots.set(key, frais.payload);
            memoryStateRevisions.set(key, frais.revision);
          } else {
            // La ligne a disparu en base (suppression concurrente) : l
            // entite n existe plus. On la retire de la memoire (le miroir
            // ne doit pas montrer une entite fantome) ET on oublie sa
            // revision : le prochain essai part du principe « creation ».
            kindMap.delete(entity.id);
            memoryStateSnapshots.delete(key);
            memoryStateRevisions.delete(key);
          }
          throw makeError('STATE_CONFLICT', 'Une autre instance a modifié cette entité. Réessaie.');
        }
        if (resultat === OCC_ECHEC) {
          kindMap.set(entity.id, ancien);
          memoryStateSnapshots.set(key, ancien);
          onStateWriteFailure('ecriture d etat impossible');
          throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
        }
        // Succès : révision locale = observee + 1.
        memoryStateRevisions.set(key, observee + 1);
      } else {
        // Création : INSERT (et non upsert).
        //
        // Un upsert ECRAASSAIT une ligne deja presente et REMETTAIT sa
        // revision a 1 : la revision RECULAIT en base - le compare-and-swap
        // perdait sa garantie, et l entite ecrasee par une autre instance
        // disparaissait sans trace.
        //
        // L INSERT refuse le doublon (23505) : c est un CONFLIT attendu,
        // pas une panne. On adopte alors l etat deja present, comme pour
        // un conflit de revision.
        const insere = await sbInsert('state_snapshots', {
          kind, entity_id: entity.id, payload: entity, updated_at: getNow(), revision: 1,
        });
        if (!insere) {
          // Doublon (23505) ou echec d ecriture : on relit la base pour
          // savoir lequel des deux, et on agit en consequence.
          const frais = await rechargerStateEntity(kind, entity.id);
          if (frais) {
            kindMap.set(entity.id, frais.payload);
            memoryStateSnapshots.set(key, frais.payload);
            memoryStateRevisions.set(key, frais.revision);
            throw makeError('STATE_CONFLICT', 'Une autre instance a créé cette entité. Réessaie.');
          }
          kindMap.delete(entity.id);
          memoryStateSnapshots.delete(key);
          onStateWriteFailure('ecriture d etat impossible');
          throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
        }
        memoryStateRevisions.set(key, 1);
      }
    } else {
      const ok = await sbUpsert('state_snapshots', { kind, entity_id: entity.id, payload: entity, updated_at: getNow() });
      if (!ok) {
        // FAIL CLOSED, comme `replaceStateCollection`. Avaler l'échec renvoyait
        // « réussi » au client alors que la base n'avait rien : un règlement
        // interrompu se relancerait en croyant l'état persisté.
        if (ancien) {
          kindMap.set(entity.id, ancien);
          memoryStateSnapshots.set(key, ancien);
        } else {
          kindMap.delete(entity.id);
          memoryStateSnapshots.delete(key);
        }
        onStateWriteFailure('ecriture d etat impossible');
        throw makeError('SERVER_BUSY', 'Écriture en base impossible, réessaie dans un instant.');
      }
      // Sans colonne, la révision mémoire ne porte pas de garantie : on
      // l'incrémente quand même pour garder la structure cohérente.
      memoryStateRevisions.set(key, (revisionAncienne ?? 0) + 1);
    }
  }
};

// ─── Memory Cleanup ──────────────────────────────────────────────────────────
// ─── FedaPay Transaction Idempotency ────────────────────────────────────────
