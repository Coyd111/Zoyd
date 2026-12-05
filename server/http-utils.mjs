/**
 * server/http-utils.mjs - Conventions HTTP du serveur : cookies, CORS,
 * reponse JSON, lecture du corps, resolution des sessions, mapping des
 * erreurs metier vers un statut HTTP.
 *
 * C'est la couche de serialisation unique : les modules de routes y passent
 * pour ecrire une reponse, sans jamais ecrire d'en-tetes a la main.
 *
 * INVARIANT : `respondJson` est la SEULE sortie JSON : elle porte les
 *   en-tetes CORS/securite et l'enregistrement des metriques. Une route qui
 *   ecrit avec `res.writeHead` echappe aux deux.
 * INVARIANT : le cookie de rotation de session est pose par `respondJson`
 *   depuis `req._authRotation`, AVANT `writeHead` : une seule tentative, la
 *   rotation etant asynchrone.
 * INVARIANT : les deux resolutions de token ne sont PAS interchangeables.
 *   `getAuthenticatedRealtimeSession` n'accepte que l'en-tete Bearer, car le
 *   cookie `zoyd_auth` n'est PAS un token temps reel.
 * INVARIANT : `readSessionToken` est LA resolution de token du garde
 *   d'authentification : toute action qui vise LA SESSION authentifiee
 *   (marquage 2FA, rotation) doit passer par elle, sinon elle vise une
 *   session differente de celle que le garde a authentifiee.
 * INVARIANT : toute erreur metier porte un `error.code` : c'est ce code que
 *   `mapPersistenceError` fait correspondre ; un code inconnu tombe sur un
 *   500 generique.
 * INVARIANT : le corps de requete est plafonne a 1 Mo et le socket est
 *   detruit au-dela (sans quoi un seul client peut saturer le serveur).
 * PIEGE : `readBearerToken` privilegie le COOKIE alors que
 *   `getAuthenticatedAppSession` privilegie l'en-tete Authorization : les
 *   priorites sont volontairement inversees.
 * PIEGE : `readSessionToken` (en-tete d'abord) est donc la seule resolution
 *   qui designe la session reellement authentifiee par le garde. Utiliser
 *   `readBearerToken` pour agir SUR cette session (marquage 2FA) vise une
 *   session differente des que le garde a authentifiee.
 * PIEGE : `getCorsOrigin` renvoie '' pour une origine non whitelistee :
 *   l'en-tete `Access-Control-Allow-Origin` est alors OMIS de la reponse,
 *   jamais pose a '' — une valeur vide est invalide (spec Fetch) et ferait
 *   remonter au navigateur un message trompeur sur le vrai motif du refus.
 * PIEGE : ni CSP ni `X-XSS-Protection` ici : ces regles visent les
 *   DOCUMENTS (vercel.json), pas une reponse JSON.
 * PIEGE : `normalizePathForMetrics` doit etre applique au pathname avant de
 *   l'utiliser comme label, sinon la cardinalite des series explose.
 * PIEGE : une coupure du client pendant la lecture du corps remonte
 *   `CLIENT_ABORTED` - ce n'est pas une session invalide.
 */

import { getAuthSession, getRealtimeSession, getUserById } from './persistence.mjs';
import { incCounter, endTimer } from './metrics.mjs';
import log from './logger.mjs';

/**
 * @param {string} name
 * @param {string} value
 * @param {object} [options]
 * @returns {string}
 */
export const serializeCookie = (name, value, options = {}) => {
  const parts = [`${name}=${encodeURIComponent(value)}`];

  if (options.maxAge != null) {
    parts.push(`Max-Age=${options.maxAge}`);
  }
  if (options.domain) {
    parts.push(`Domain=${options.domain}`);
  }
  if (options.path) {
    parts.push(`Path=${options.path}`);
  }
  if (options.expires) {
    parts.push(`Expires=${options.expires.toUTCString()}`);
  }
  if (options.httpOnly) {
    parts.push('HttpOnly');
  }
  if (options.secure) {
    parts.push('Secure');
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }

  return parts.join('; ');
};

/**
 * Cookie de session centralisé. Le front (Vercel) et l'API (Render) sont
 * cross-origin : en production il faut SameSite=None + Secure pour que le
 * navigateur envoie le cookie. En dev local (http), Lax sans Secure.
 * @param {string} value - token (ou '' pour déconnecter)
 * @param {number} maxAge - secondes (0 = suppression)
 * @returns {string}
 */
export const serializeAuthCookie = (value, maxAge) => {
  const isProd = process.env.NODE_ENV === 'production';
  return serializeCookie('zoyd_auth', value, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    maxAge,
    path: '/',
  });
};

/** @type {string[]} */
const devOrigins = process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173'];
export const ALLOWED_ORIGINS = [
  ...(process.env.ZOYD_ALLOWED_ORIGINS
    ? process.env.ZOYD_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : []),
  // Les origines de dev sont AJOUTEES, pas SUBSTITUEES : poser
  // ZOYD_ALLOWED_ORIGINS ne doit pas rendre le front Vite local
  // injoignable (le gabarit .env.server.example le pose : la liste etait
  // alors remplacee, et tout appel du front local partait en erreur CORS).
  // Elles sont VIDES en production (NODE_ENV=production) : la liste de
  // production — donc le garde CSRF et le handshake WebSocket — est inchangee.
  ...devOrigins,
  'https://zoyd.vercel.app',
  // zoyd.africa / www.zoyd.africa retires : DNS mort ; un domaine
  // reattribue aurait herite de la liste CORS/CSP (usurpation d'origine).
];

/**
 * Fail-closed : les secrets de debug (tokens, codes) ne sont exposés en
 * réponse que si ALLOW_DEBUG_CODES=true explicite. NODE_ENV absent = prod.
 */
export const ALLOW_DEBUG_CODES = process.env.ALLOW_DEBUG_CODES === 'true';

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
export const getCorsOrigin = (req) => {
  const origin = req.headers.origin || '';
  return ALLOWED_ORIGINS.includes(origin) ? origin : '';
};

/**
 * Send a JSON response with security headers and optional metrics recording.
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {object} payload
 * @param {import('node:http').IncomingMessage} [req]
 */
export const respondJson = (res, statusCode, payload, req = null) => {
  const effectiveReq = req || res._req;
  const origin = effectiveReq ? getCorsOrigin(effectiveReq) : ALLOWED_ORIGINS[0];

  // Rotation de session : la session d'origine a ete renouvellee pendant le
  // traitement. Le nouveau token voyage dans le Set-Cookie de cette reponse —
  // c'est ce qui manquait pour que la rotation soit operante en cookie.
  // Une seule tentative par requete : la rotation est asynchrone, l'en-tete
  // doit etre pose avant `writeHead`.
  const rotatedToken = effectiveReq?._authRotation;
  if (rotatedToken && !res.headersSent) {
    try {
      res.setHeader('Set-Cookie', serializeAuthCookie(rotatedToken, 6 * 60 * 60));
      effectiveReq._authRotation = null;
    } catch (err) {
      log.error('Échec de la pose du cookie de session renouvele', err);
    }
  }

  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    // PAS de `X-XSS-Protection`. L'en-tete est deprecated et IGNORE par tous
    // les navigateurs modernes ; sa variante `1; mode=block` a meme historique
    // ment INTRODUIT des failles XSS (CVE-2011-2904) sur les vieux navigateurs
    // qui, eux, l'appliquaient encore. Il ne protege rien aujourd'hui et donne
    // une fausse impression de couverture : c'est la CSP de vercel.json qui
    // fait le travail reel, cote document.
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Vary': 'Origin',
    // PAS de Content-Security-Policy ici. Cette regle ne s'applique qu'aux
    // DOCUMENTS : sur une reponse JSON elle est inerte. Celle qui compte est
    // posee par vercel.json sur les fichiers HTML, et celle-la n'autorise
    // `unsafe-inline` que pour `style-src` (le <style> inline de index.html).
  };

  // L'en-tete n'est pose QUE si l'origine est blanche. Une valeur VIDE est
  // invalide (spec Fetch : une seule origine ou `*`) : le navigateur la
  // refuse et remonte « header contains the invalid value '' » — un message
  // qui masque le vrai motif (origine non autorisee). Omettre l'en-tete
  // donne le refus attendu, sans message trompeur.
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
  }

  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));

  if (effectiveReq && effectiveReq._metricsStart) {
    const pathname = effectiveReq._metricsPathname || 'unknown';
    const method = effectiveReq.method || 'UNKNOWN';
    const labels = { method, status: String(statusCode) };
    incCounter('zoyd_http_requests_total', labels);
    endTimer('zoyd_http_request_duration_seconds', effectiveReq._metricsStart, { method, pathname });
    if (statusCode >= 500) incCounter('zoyd_http_errors_total', { method, status: String(statusCode) });
  }
};

/**
 * @param {string} url
 * @returns {{ limit: number, offset: number }}
 */
export const parseQueryParams = (url) => {
  const params = new URL(url, 'http://localhost').searchParams;
  return {
    limit: Math.min(Math.max(parseInt(params.get('limit') || '100', 10) || 100, 1), 500),
    offset: Math.max(parseInt(params.get('offset') || '0', 10) || 0, 0),
  };
};

/**
 * @param {Array} arr
 * @param {{ limit: number, offset: number }} opts
 * @returns {{ items: Array, hasMore: boolean }}
 */
export const paginate = (arr, { limit, offset }) => {
  const items = arr.slice(offset, offset + limit);
  return { items, hasMore: offset + limit < arr.length };
};

/** @type {number} Max request body size in bytes (1 MB). */
export const BODY_SIZE_LIMIT = 1 * 1024 * 1024;

/**
 * Parse a JSON request body with size limit enforcement.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<object>}
 */
export const parseRequestBody = async (req) => {
  const chunks = [];
  let totalSize = 0;
  try {
    for await (const chunk of req) {
      totalSize += chunk.length;
      if (totalSize > BODY_SIZE_LIMIT) {
        // On coupe le socket : sans ca, le client continuait d'envoyer le
        // corps et Node gardait le flux ouvert en memoire (le serveur pouvait
        // etre sature par une seule requete de 1 Go).
        req.destroy?.();
        throw Object.assign(new Error('Payload trop volumineux (max 1MB).'), { code: 'PAYLOAD_TOO_LARGE' });
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error?.code === 'PAYLOAD_TOO_LARGE') throw error;
    // Socket coupe par le client en cours de lecture : on ne remonte pas une
    // erreur INVALIDE, `getAuthenticatedAppSession` la traiterait a tort.
    if (error?.name === 'AbortError' || error?.code === 'ECONNRESET') {
      throw Object.assign(new Error('Requete interrompue.'), { code: 'CLIENT_ABORTED' });
    }
    throw error;
  }
  const rawBody = Buffer.concat(chunks).toString('utf8');
  if (!rawBody) return {};
  try {
    return JSON.parse(rawBody);
  } catch {
    throw Object.assign(new Error('Corps de requête JSON invalide.'), { code: 'INVALID_JSON' });
  }
};

/**
 * Extract a bearer token from the request cookie or Authorization header.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null}
 */
export const readBearerToken = (req) => {
  const cookies = req.headers.cookie;
  if (cookies) {
    const cookieToken = cookies.split(';').find(c => c.trim().startsWith('zoyd_auth='));
    if (cookieToken) {
      const value = cookieToken.split('=').slice(1).join('=').trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }

  const authorization = req.headers.authorization || '';
  if (!authorization.startsWith('Bearer ')) return null;
  return authorization.slice('Bearer '.length).trim();
};

/**
 * Le token de session reellement utilise par le garde d'authentification.
 *
 * `readBearerToken` privilegie le COOKIE ; `getAuthenticatedAppSession`
 * privilegie l'en-tete `Authorization`. Les deux resolutions sont
 * volontairement inversees (cf. `getAuthenticatedRealtimeSession`, qui
 * n'accepte que l'en-tete), donc elles ne designent PAS la meme session
 * quand une requete porte les deux.
 *
 * Consequence concrete du melange : le garde `requireAdmin` authentifie la
 * session de l'en-tete `Authorization`, mais le marquage 2FA partait sur le
 * COOKIE. Une requete portant les deux attribuait `admin2faVerified = true`
 * a la session du cookie — c'est-a-dire a une session VOLEE pendant cinq
 * minutes, avec le droit de deplacer l'argent.
 *
 * Toute action qui vise LA SESSION authentifiee passe donc par ici.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null}
 */
export const readSessionToken = (req) => {
  const authorization = req.headers.authorization || '';
  if (authorization.startsWith('Bearer ')) {
    const token = authorization.slice('Bearer '.length).trim();
    if (token) return token;
  }
  // Repli sur le cookie : meme ordre que `readBearerToken` pour le cas
  // « pas d'en-tete », donc exactement le meme token.
  return readBearerToken(req);
};

/**
 * Resolve the authenticated app session from the request token.
 *
 * La rotation est active sur les deux chemins. Le nouveau token est depose
 * dans `req._authRotation`, que `respondJson` convertit en Set-Cookie : c'est
 * ce qui manquait pour que la rotation ne casse pas le cookie. Le chemin
 * `Authorization: Bearer` ne peut pas etre renouvelle par un cookie — le
 * nouveau token est donc expose en reponse pour un client qui sait le
 * consommer ; a defaut il garde l'ancien pendant la fenetre de grace.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {object|null}
 */
export const getAuthenticatedAppSession = (req) => {
  const emitToken = (token) => { req._authRotation = token; };
  const token = readSessionToken(req);
  return token ? getAuthSession(token, { emitToken }) : null;
};

/**
 * Le role COURANT d'un socket temps reel.
 *
 * Pourquoi relire, et ne pas se fier a `socket.data.session`
 * -------------------------------------------------------
 * `io.use` (realtime-server.mjs) FIGE `socket.data.session` au moment de la
 * connexion : or une session socket vit des HEURES. Un administrateur
 * retrograde — ou un compte compromis puis retrograde — gardait donc le
 * droit d'ecrire un push arbitraire (titre, corps, url) sur le telephone de
 * n'importe quel joueur pendant toute la duree de vie de ses sockets : un
 * vecteur de phishing deguise en notification officielle.
 *
 * C'est le meme defaut que celui corrige pour le bannissement : le controle
 * portait sur l'evenement declencheur (la connexion) et non sur l'etat
 * courant.
 *
 * `getRealtimeSession` (persistence.mjs) relit DEJA le role a chaque appel
 * et supprime la session si le compte a disparu ou est banni : on s'appuie
 * dessus. Quand le jeton temps reel est inconnu (reconnexion par cookie),
 * on relit le compte lui-meme — c'est la meme source de verite.
 *
 * @param {string|null} token - Jeton temps reel, s'il est connu
 * @param {string} userId - Identifiant du compte du socket
 * @returns {string|null} Le role courant, ou `null` si la session n'est plus valide
 */
export const resolveRealtimeRole = (token, userId) => {
  if (token) {
    const live = getRealtimeSession(token);
    // Session invalide (expiree, bannie, compte supprime) : plus AUCUN
    // privilege. On ne se rabat pas sur le compte : la session temps reelle
    // fait foi.
    if (!live) return null;
    return live.role || null;
  }
  const user = getUserById(userId);
  return user?.role || null;
};

/**
 * Resolve the authenticated realtime session from the request token.
 * @param {import('node:http').IncomingMessage} req
 * @returns {object|null}
 */
export const getAuthenticatedRealtimeSession = (req) => {
  // L'en-tête Authorization d'abord, PAS readBearerToken : celui-ci privilégie
  // le cookie zoyd_auth, qui n'est PAS un token realtime. Le front appelle ces
  // routes sans `credentials: include` (cross-origin), donc ça marchait par
  // chance ; le jour où le cookie est envoyé, getRealtimeSession(cookie) → null
  // → 401 sur le bootstrap realtime (reconnexion en boucle) et push-subscribe
  // échoué en silence.
  const auth = req.headers.authorization || '';
  const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return bearerToken ? getRealtimeSession(bearerToken) : null;
};

/**
 * Extract the pathname from an incoming request.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
export const getPathname = (req) => new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;

/**
 * Normalize a pathname by replacing dynamic segments with wildcards for metrics.
 * @param {string} pathname
 * @returns {string}
 */
export const normalizePathForMetrics = (pathname) =>
  pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/*')
    .replace(/\/M-[A-Za-z0-9]+/g, '/M/*')
    .replace(/\/T-[A-Za-z0-9]+/g, '/T/*')
    .replace(/\/FR-[A-Za-z0-9-]+/g, '/FR/*')
    // Battle Royale : `BR-MUWJBH2Z-WI` et les ligues `LS-XXXX`. Sans ces
    // motifs, chaque salon cree devenait une serie de metrique distincte :
    // la cardinalite des labels explosait et les evictionenses de
    // MAX_COUNTER_ENTRIES commencaient a perdre des compteurs.
    .replace(/\/BR-[A-Za-z0-9-]+/g, '/BR/*')
    .replace(/\/LS-[A-Za-z0-9-]+/g, '/LS/*')
    .replace(/\/NOTIF-[A-Za-z0-9-]+/g, '/NOTIF/*');

/**
 * Map a persistence-layer error code to an HTTP status and message.
 * @param {Error & { code?: string }} error
 * @returns {{ status: number, message: string, code: string }}
 */
export const mapPersistenceError = (error) => {
  const code = error?.code || 'UNKNOWN_ERROR';
  const message = error?.message || 'Une erreur serveur est survenue.';
  switch (code) {
    case 'INVALID_REGISTRATION':
    case 'IDEMPOTENCY_KEY_REQUIRED':
    case 'ACTIVE_WAGER':
      return { status: 400, message, code };
    // P1 C1 (audit-3) : CLIENT_ABORTED (le client a coupe la connexion pendant
    // la lecture du corps, parseRequestBody) tombait dans le `default` →
    // faux 500 logge en erreur et compte dans les metriques 5xx
    // (respondMappedError ne logge que les 500, le compteur que les >= 500).
    // La requete a ete recue puis abandonnee : meme groupe que INVALID_JSON.
    // audit-5 (B-1) : INVALID_TEAM limite creatorTeam a {0,1} a la creation
    // (le reglement crashait sinon sur l'index Elo inconnu) ; audit-5 (B-4)
    // : INVALID_ENTRY_FEE refuse la creation d'un tournoi gratuit, qui ne
    // pourrait JAMAIS etre inscript (lockEntryFee rejette un montant nul).
    case 'CLIENT_ABORTED':
    case 'INVALID_JSON':
    case 'PAYLOAD_TOO_LARGE':
    case 'INVALID_TRANSACTION_ID':
    case 'INVALID_ENTRY_FEE':
    case 'INVALID_AMOUNT':
    case 'WITHDRAWAL_MIN':
    case 'MATCH_SEGMENT_MISMATCH':
    case 'ROOM_INCOMPLETE':
    case 'ROOM_TOO_EARLY':
    case 'PROOFS_REQUIRED':
    case 'DISPUTE_INCOMPLETE':
    case 'MATCH_NOT_READY':
    case 'CHECKIN_REQUIRED':
    case 'INVALID_MATCH':
    case 'INVALID_TEAM':
    case 'NOT_ENOUGH_PLAYERS':
    case 'QUALIFICATION_INCOMPLETE':
    case 'REGISTRATION_CLOSED':
    case 'NOT_JOINED':
    case 'MATCH_ALREADY_LIVE':
    case 'NO_PLAYERS':
    case 'INVALID_DAY':
    case 'INVALID_RESULTS':
    case 'INVALID_ARBITER':
    case 'INVALID_PAYOUT':
    case 'INVALID_MODE':
    case 'INVALID_MAP':
    case 'INVALID_RANKING_MODE':
    case 'INVALID_DATE':
      return { status: 400, message, code };
    case 'INVALID_CREDENTIALS':
    case 'UNAUTHORIZED':
      return { status: 401, message, code };
    case 'ACCOUNT_LOCKED':
      return { status: 423, message, code };
    // Sans LEGAL_NOT_ACCEPTED et INVALID_FORMAT dans ce groupe, ils tombaient
    // dans le `default` → 500 « Erreur serveur inattendue » pour une simple
    // erreur de saisie côté client (consentement 18+/CGU non coché, format de
    // tournoi hors 1VS1-5VS5).
    case 'WEAK_PASSWORD':
    case 'RESET_FAILED':
    case 'INVALID_EMAIL':
    case 'INVALID_OPERATOR':
    case 'INVALID_PHONE':
    case 'PHONE_COUNTRY_MISMATCH':
    case 'PLACEHOLDER_PHONE':
    case 'INVALID_COUNTRY':
    case 'LEGAL_NOT_ACCEPTED':
    case 'INVALID_FORMAT':
      return { status: 400, message, code };
    case 'FORBIDDEN':
    case 'TRANSACTION_NOT_OWNED':
    case 'ACCOUNT_NOT_ACTIVATED':
      return { status: 403, message, code };
    case 'DUPLICATE_PSEUDO':
    case 'DUPLICATE_EMAIL':
    case 'DUPLICATE_PHONE':
    case 'DUPLICATE_GAME_ID':
    case 'ALREADY_LOCKED':
    case 'TRANSACTION_IN_PROGRESS':
case 'INSUFFICIENT_FUNDS':
      case 'DAILY_WITHDRAWAL_LIMIT':
      case 'MATCH_CLOSED':
    case 'MATCH_NOT_LIVE':
    case 'ALREADY_JOINED':
    case 'ROLE_CONFLICT':
    case 'TRUST_REQUIRED':
    case 'NO_SLOT_AVAILABLE':
    case 'ARBITER_TAKEN':
    case 'STATE_CONFLICT':
    case 'SELF_BLOCK':
    case 'TRANSACTION_ALREADY_PROCESSED':
    case 'MATCH_LAUNCHED':
    case 'CREATOR_CANNOT_LEAVE':
    case 'NOT_IN_MATCH':
    case 'OPPONENTS_PRESENT':
    case 'MATCH_DISPUTED':
    case 'MATCH_ALREADY_STARTED':
      return { status: 409, message, code };
    // Sortie volontaire + annulation du createur (match-engine, 2026-11-06) :
    // conflits d etat — match deja lance, createur qui tente une sortie,
    // joueur absent du roster, adversaire deja engage, litige en cours.
    // 409 partout : le demandeur peut changer d avis tout de suite, la
    // ressource subsiste.
    // `MATCH_ALREADY_STARTED` (bb58fb1, 2026-11-09) : l annulation du
    // createur sur un match LANCE est un refus metier, comme les autres.
    // Sans ce cas, le code tombait dans le 500 generique — un refus normal
    // se deguisait en panne du serveur, et le client ne pouvait plus
    // distinguer les deux.
    // Squads libres (2026-11-05) : la squad existe mais est deja complete.
    // 409 : conflit d'etat transitoire, le client peut choisir une autre
    // squad et reessayer tout de suite.
    case 'SQUAD_FULL':
      return { status: 409, message, code };
    case 'PAYMENT_NOT_CONFIGURED':
    case 'TRANSACTION_NOT_APPROVED':
    case 'FEDAPAY_API_ERROR':
      return { status: 400, message, code };
    case 'PAYOUT_FAILED':
      return { status: 502, message, code };
    // Annulation admin interrompue par un echec d ecriture portefeuille
    // (refundMatchPlayers) : rien n est clos, le service wallet est en
    // amont indisponible — meme traitement que l echec de versement.
    case 'REFUND_FAILED':
      return { status: 502, message, code };
    case 'SERVER_BUSY':
      return { status: 503, message, code };
    case '2FA_ALREADY_ENABLED':
      return { status: 409, message, code };
    case 'DELETE_FAILED':
      return { status: 503, message, code };
    case 'RESULT_NOT_FOUND':
    case 'RESULT_ALREADY_EXISTS':
    case 'DISPUTE_ALREADY_OPEN':
    case 'DISPUTE_NOT_FOUND':
    case 'DISPUTE_ALREADY_ESCALATED':
    case 'ALREADY_FRIENDS':
    case 'ACCOUNT_ALREADY_ACTIVE':
    case 'REQUEST_PENDING':
    case 'ALREADY_CONFIRMED':
    case 'INVALID_REQUEST':
      return { status: 409, message, code };
    case 'NOT_FOUND':
    case 'MATCH_NOT_FOUND':
    case 'TOURNAMENT_NOT_FOUND':
    case 'LEAGUE_NOT_FOUND':
    case 'CHANNEL_NOT_FOUND':
    case 'PLAYER_NOT_FOUND':
      return { status: 404, message, code };
    // Squads libres (2026-11-05) : la squad que l'on veut rejoindre n'existe
    // pas (ou a ete videe/reseede au lancement). 404 : la ressource a
    // disparu, et non une erreur serveur (le `default` renvoie 5xx).
    case 'SQUAD_NOT_FOUND':
      return { status: 404, message, code };
    case 'USER_NOT_FOUND':
    case 'LOBBY_NOT_FOUND':
      return { status: 404, message, code };
    // ─── Battle Royale ────────────────────────────────────────────────────
    // Conflits d'etat : le salon est deja plein/lance/regle, le joueur est
    // deja inscrit ou elimine. 409 et non 400 : le client peut reessayer.
    // (`ALREADY_JOINED` et `NOT_ENOUGH_PLAYERS` sont deja mappes plus haut.)
    // audit-5 : l'arbitre du salon ne peut pas s'y inscrire joueur (conflit
    // de role permanent — la designation est figee a la creation).
    case 'ARBITER_CANNOT_JOIN':
    case 'ALREADY_CHECKED_IN':
    case 'ALREADY_LIVE':
    case 'ALREADY_ELIMINATED':
    case 'ALREADY_FINISHED':
    case 'TEAM_FULL':
    case 'LOBBY_FULL':
    case 'LOBBY_CLOSED':
    case 'LOBBY_NOT_LIVE':
    case 'PLAYER_DEAD':
    case 'PLAYER_ABSENT':
    case 'TOO_EARLY':
    // Le raisonnement (un match sans arbitre est un etat en attente, pas un
    // acces refuse) est dans le commit : il ne peut pas vivre ici, entre deux
    // `case` — la regle no-fallthrough le refuse.
    case 'ARBITER_REQUIRED':
    case 'NO_PRESENT':
      return { status: 409, message, code };
    default:
      return { status: 500, message: 'Une erreur serveur est survenue.', code };
  }
};

/**
 * Send a JSON error response derived from a mapped persistence error.
 * @param {import('node:http').ServerResponse} res
 * @param {Error} error
 */
export const respondMappedError = (res, error) => {
  const mapped = mapPersistenceError(error);
  if (mapped.status === 500) {
    log.error('[HTTP] 500', { message: error?.message, code: mapped.code, stack: error?.stack?.split('\n').slice(0, 3).join(' | ') });
  }
  respondJson(res, mapped.status, { ok: false, error: mapped.message, code: mapped.code });
};
