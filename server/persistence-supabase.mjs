/**
 * server/persistence-supabase.mjs - Helpers Supabase sans etat partage.
 * Les modules d'agregats les utilisent directement, jamais via la facade
 * persistence.mjs, pour eviter les cycles d'imports.
 */
import { supabase } from './supabase.mjs';
import { createLogger } from './logger.mjs';

const log = createLogger('persistence');

const sbCatch = (label, err) => { log.error(`[SB] ${label}`, { error: err?.message || String(err) }); };

/** Fire-and-forget: sbUpsert that won't throw even if unawaited. */
/**
 * Execute un effet Supabase best-effort sans jamais bloquer l'appelant.
 *
 * `Promise.resolve()` encapsule le retour : les query builders PostgREST sont
 * des thenables (`.then` uniquement dans @supabase/postgrest-js 2.x, pas de
 * `.catch`). Les passer directement provoquait `fn(...).catch is not a
 * function` — une exception non rattrapee dans un setInterval, donc
 * `process.exit(1)` via le gestionnaire uncaughtException, et un crash en
 * boucle du service. Mieux vaut une fonction qui echoue silencieusement
 * qu'un arret de production.
 */
export const sbFire = (label, fn) => {
  try {
    Promise.resolve().then(() => fn()).catch((e) => sbCatch(label, e));
  } catch (e) {
    sbCatch(label, e);
  }
};

export const sbUpsert = async (table, data) => {
  if (!supabase) return;
  const { error } = await supabase.from(table).upsert(data);
  if (error) {
    log.error(`${table} upsert error`, { message: error.message, code: error.code, detail: error.detail });
    return false;
  }
  return true;
};

export const sbDelete = async (table, filters) => {
  if (!supabase) return;
  let q = supabase.from(table).delete();
  for (const [col, val] of Object.entries(filters)) {
    q = q.eq(col, val);
  }
  const { error } = await q;
  if (error) log.error(`${table} delete error`, { message: error.message });
};

export const sbInsert = async (table, data) => {
  if (!supabase) return;
  const { error } = await supabase.from(table).insert(data);
  if (!error) return true;
  if (error.code === '23505') return false; // deja traite : doublon attendu
  log.error(`${table} insert error`, { message: error.message, code: error.code, detail: error.detail });
  return false;
};

export const sbSelect = async (table, filters = {}, columns = '*') => {
  if (!supabase) return [];
  let q = supabase.from(table).select(columns);
  for (const [col, val] of Object.entries(filters)) {
    q = q.eq(col, val);
  }
  const { data, error } = await q;
  if (error) {
    log.error(`${table} select error`, { message: error.message });
    return [];
  }
  return data || [];
};

export const sbDeleteStrict = async (table, filters) => {
  if (!supabase) return false;
  try {
    let q = supabase.from(table).delete();
    for (const [col, val] of Object.entries(filters)) {
      q = q.eq(col, val);
    }
    const { error } = await q;
    if (error) {
      log.error(`${table} strict delete error`, { message: error.message });
      return false;
    }
    return true;
  } catch (err) {
    log.error(`${table} strict delete error`, { message: err.message });
    return false;
  }
};

export const sbDeleteMulti = async (table, col, values) => {
  if (!supabase || values.length === 0) return;
  const { error } = await supabase.from(table).delete().in(col, values);
  if (error) log.error(`${table} delete-in error`, { message: error.message });
};

export const sbUpdate = async (table, filters, patch) => {
  if (!supabase) return false;
  let q = supabase.from(table).update(patch);
  for (const [col, val] of Object.entries(filters)) {
    q = q.eq(col, val);
  }
  const { error } = await q;
  if (error) {
    log.error(`${table} update error`, { message: error.message, code: error.code });
    return false;
  }
  return true;
};
