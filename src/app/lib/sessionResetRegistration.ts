/**
 * sessionResetRegistration - branche privee de la purge de session.
 *
 * Importe UNIQUEMENT depuis le runtime authentifie. Le bootstrap public
 * ne connait alors que le registre leger sessionPurge, pas les stores
 * metier ni Socket.IO.
 *
 * INVARIANT : l'enregistrement est synchrone a l'evaluation du module et
 * n'est jamais desenregistre au logout. Sur un changement A -> B dans la
 * meme SPA, la purge de A est donc deja disponible avant l'ecriture de B.
 */
import { resetAllSessionStores } from './sessionReset';
import { setSessionPurgeHandler } from './sessionPurge';

setSessionPurgeHandler(resetAllSessionStores);
