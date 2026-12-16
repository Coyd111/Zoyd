# Audit production et corrections — 15–16 décembre 2026

## 1. Périmètre et état de déploiement

- Production auditée : `https://zoyd.vercel.app` et `https://zoyd.onrender.com`.
- Build de production relevé : `5bb32f143b1a` ; API : `deployedCommitShort: 5bb32f1`.
- HEAD local inchangé : `5bb32f1`. **Aucun commit et aucun push réalisés.**
- Les corrections décrites ci-dessous sont dans la working tree locale. Elles ne sont pas encore présentes sur le site de production.
- Parcours couverts : pages publiques, authentification joueur, navigation MJ/tournois/BR/ligue/chat/infos/gains/profil/paramètres/classements, pages de détail disponibles, API publique et authentifiée, PWA et hors ligne.
- Exclus comme demandé : dépôt réel, retrait réel et toute opération FedaPay. Aucun wager payant créé en production.

L'audit live API antérieur est de **21/21 tests verts**. Le parcours joueur live élargi de cette passe est vert en **2,1 min** : 13 routes fixes et jusqu'à 4 pages de détail lues dynamiquement selon leur disponibilité. Le compte jetable est supprimé par `afterEach` ; le compteur public est revenu et resté à **12 joueurs**.

## 2. Anomalies corrigées localement

### 2.1 Page 404 et routage Vercel

| Critère / impact | Constat de production | Correction locale | Preuve |
|---|---|---|---|
| WCAG 1.3.1, 2.4.1 — P0 | `public/404.html` sans `h1` ni `main` | Document autonome avec `main`, `h1`, explication et lien d'accueil | Test de structure + rendu navigateur |
| WCAG 1.4.3, 2.4.7 — P0 | Texte presque invisible et aucun style de focus explicite | Couleurs lisibles, cible de 44 px et outline `:focus-visible` | Gates `measure_render` et `verify_states`, sortie 0 |
| SEO | Pas de description ni directive anti-indexation | `meta description` et `robots=noindex` | `src/lib/static-404.test.ts` |
| 404 douces — P1 | `/auth/inexistant` et `/mj/inexistant` réécrits vers la SPA avec HTTP 200 | Rewrites limités aux routes réellement déclarées | `src/lib/vercel-rewrites.test.ts` |

Les routes à identifiant (`/profil/:id`, `/br/:lobbyId`, `/br-league/:seasonId`, `/mj/match/:id`, `/mj/tournois/:id`) restent servies par la SPA : l'identifiant peut être valide, et l'état « entité introuvable » est géré par l'application.

Les suites live `live-site.spec.ts` et `live-ui-audit.spec.ts` attendent désormais explicitement la 404 statique et son **statut HTTP 404**. Elles devront être rejouées après déploiement ; la production actuelle contient encore l'ancienne page.

### 2.2 Hydratation des routes paresseuses

- Constat : warning `No HydrateFallback element provided` et racine visuellement vide pendant le premier import paresseux.
- Correction : `hydrateFallbackElement` à la racine du routeur, avec un `main` et un `role="status"` nommé « Chargement de la page ».
- Preuve : un chunk d'inscription est volontairement bloqué par Playwright, le statut devient visible, puis la page se charge sans warning `HydrateFallback`.
- Documentation React Router consultée via Context7 avant implémentation ; la version 8.5.1 n'y est pas indexée, la documentation courante a donc été utilisée.

### 2.3 Accessibilité des pages publiques

| Critère WCAG | Sévérité | Défaut mesuré | Correction locale |
|---|---:|---|---|
| 1.3.1 / 2.4.1 | P0 | 30 défauts agrégés sur 14 pages : absence de `main#contenu-principal`, lien d'évitement manquant | Un `main` ciblatable et le composant commun `SkipLink` |
| 1.3.1 / 2.4.6 | P1 | `/auth/register` affiche un `H2` décoratif avant son `H1` | Le texte décoratif redevient un paragraphe, styles inchangés |
| 4.1.2 | P0 | Bouton du menu mobile sans état ni relation avec le panneau | `aria-expanded`, `aria-controls`, panneau nommé |
| 2.1.1 / 2.4.3 | P0 | Échap ne fermait pas le menu et ne restaurait pas le focus | Fermeture par Échap et retour du focus au déclencheur |

Le menu reste un **composant de divulgation**, pas une modale : aucun `aria-modal` n'a été ajouté sans piégeage du focus ni arrière-plan inerte.

Confirmations :

- Les 14 pages ont un seul `main#contenu-principal` et commencent par leur `H1` ; la 404 React est incluse.
- **8/8 tests d'accessibilité** passent, dont axe-core sur accueil, connexion, inscription, mot de passe oublié et sélection de mode : aucune violation `serious` ou `critical` dans cette mesure.
- Les deux gates de rendu de la 404 statique sortent avec le code 0. Aucun ratio numérique supplémentaire n'est affirmé sans sortie mesurée.

### 2.4 Service worker et PWA

Constats confirmés dans le code et par des tests d'exécution :

1. `activate` supprimait `zoyd-assets-v3`, donc le cache dynamique que le worker lui-même remplissait.
2. La purge supprimait aussi tout cache non ZOYD présent sur la même origine.
3. La revalidation d'un asset l'écrivait dans `zoyd-v6` alors que sa première écriture utilisait `zoyd-assets-v3`.
4. `index.html` chargeait `/sw-register.js` et `useServiceWorker.ts` enregistrait aussi `/sw.js`.

Corrections locales :

- Préserver `zoyd-v6`, `zoyd-assets-v3` et les caches étrangers ; purger seulement les anciens caches préfixés `zoyd-`.
- Revalider les assets dans `DYNAMIC_CACHE`.
- Supprimer le second script de `index.html` ainsi que `public/sw-register.js` ; le hook reste l'unique point d'enregistrement.
- Régénérer `dist` et vérifier l'absence de `dist/sw-register.js` et de toute référence correspondante dans `dist/index.html`.
- Aucune réponse `/api/` ni `version.json` n'est mise en cache ; le 503 JSON hors ligne est inchangé.

Smoke PWA live avant correction : manifeste, activation, absence de cache API/version, navigation hors ligne et API hors ligne tous validés. **Limite** : ce Chromium headless impose `Notification.permission=denied` même après `grantPermissions`, y compris pour un appel natif direct. L'affichage visuel d'une notification est donc **non vérifié dans ce navigateur**, pas déclaré défaillant. Le handler `SHOW_NOTIFICATION` est en revanche validé dans le harnais VM, et le cycle REST push subscribe/unsubscribe passe dans la suite API locale.

### 2.5 Nom accessible du solde animé — complément du 16 décembre

- **WCAG 2.5.3, P1** : axe a relevé `label-content-name-mismatch` sur le lien solde de la Navbar, dans le bracket du tournoi et le salon BR.
- Cause : `aria-label` publiait immédiatement le solde cible, tandis qu'`AnimatedNumber` affichait encore une valeur intermédiaire du spring. Le test déterministe a capturé « Portefeuille — solde 500 ZC » comme nom accessible alors que le montant visible était « 0,5 ZC ».
- Correction locale : suppression de l'`aria-label` dupliqué ; un préfixe `sr-only` et le montant animé composent désormais ensemble le nom accessible. Le calcul du solde, le montant visible et la destination `/wallet` sont inchangés.
- Régression couverte dans `e2e/ui/layout.spec.ts` : réponse wallet locale retardée et mesure à chaque frame. Le test RED est devenu GREEN, et les deux audits axe initialement rouges passent **2/2**.

### 2.6 Synchronisation des sondes responsive

L'ajout du fallback d'hydratation a révélé une attente fixe insuffisante dans `e2e/ui/responsive.spec.ts` : le test E lisait `[]` parce que la BottomNav n'était pas encore montée, et le sweep A pouvait mesurer le fallback au lieu de la page. Ce n'était pas un défaut des libellés.

La sonde attend maintenant un vrai landmark (`main#main-content` ou `main#contenu-principal`), puis la BottomNav avant de lire ses libellés. Les **6/6 tests responsive** passent, E et F inclus ; aucun changement de `BottomNav.tsx` n'a été fait.

## 3. Preuves TDD RED → GREEN

Aucun checkpoint Git n'a été créé : l'interdiction explicite de commit sans demande prévaut.

| Garantie | RED constaté | GREEN constaté |
|---|---|---|
| Structure et métadonnées de la 404 | 3 tests échouent | 3 tests passent |
| Pas de 404 douce `/auth/*` et `/mj/*` | 1 test échoue | 37/37 assertions avec la 404 passent |
| Chargement accessible des routes lazy | 1 test Playwright échoue + warning reproduit | 1 test passe, warning absent |
| Landmarks, ordre des titres et menu mobile | 2 tests échouent ; 30 défauts de structure + ARIA absent | 3 tests combinés passent, hydratation incluse |
| Cycle de vie des caches SW | 2 tests VM échouent | Les caches courants/étrangers sont préservés et la revalidation est correcte |
| Enregistrement SW unique | 1 test échoue : le fichier redondant existe encore | Inclusion et `public/sw-register.js` supprimés ; artefact absent du nouveau `dist` |
| Handler de notification | Déjà couvert par le nouveau harnais | Appel `showNotification` vérifié |
| Nom accessible du solde animé | 2 violations axe + test frame par frame RED (`aria=500 ZC`, visible=`0,5 ZC`) | Régression GREEN et 2/2 audits axe |
| Sondes responsive après hydratation | E lit `[]` pendant le fallback ; F ignoré en sériel | 6/6 tests responsive GREEN |

Commandes principales :

- `pnpm exec vitest run src/lib/static-404.test.ts src/lib/vercel-rewrites.test.ts`
- `pnpm exec vitest run server/service-worker-runtime.test.mjs server/service-worker-cache.test.mjs` → **9/9**
- Tests Playwright ciblés hydratation, structure et menu → **3/3**
- `pnpm test:run` → **183 fichiers / 1 708 tests**
- `pnpm test:e2e:api -- --retries=0` → **197/197**
- `pnpm exec playwright test --project=ui --retries=0 e2e/ui/accessibility.spec.ts` → **8/8**
- `pnpm exec playwright test --project=ui --retries=0 e2e/ui/responsive.spec.ts` → **6/6**
- Régression du solde animé dans `e2e/ui/layout.spec.ts` → **1/1** ; audits axe bracket et salon BR → **2/2**
- `pnpm lint` → OK
- `pnpm typecheck` → OK
- `pnpm build -- --sourcemap` → OK
- `node scripts/audit-public-bundle.mjs` → **AUDIT BUNDLE PUBLIC OK**, 10 fichiers JS initiaux, 214,5 Ko gzip
- Suite UI locale complète : **119/119 tests validés sans retry** sur la même version du code. Le redémarrage du serveur OpenCode a interrompu la première passe après 87 réussites ; la reprise a validé les 3 écrans authentifiés restants puis les 29 derniers tests (**87 + 3 + 29 = 119**). Ce décompte est explicitement agrégé, et non présenté comme une seule exécution ininterrompue.

`package.json` ne fournit pas de script de couverture. Le seuil de 80 % n'est donc **pas mesuré** et n'est pas revendiqué ; les résultats ci-dessus sont des comptes de tests exécutés, pas une couverture de code.

## 4. Sécurité et données de production

Points confirmés sans modification des données :

- Origine malveillante sans `Access-Control-Allow-Origin` ; préflight limité à l'origine ZOYD avec credentials.
- Socket.IO refuse l'origine malveillante en polling et l'upgrade est couvert par le même filtre.
- Chemins sensibles et endpoints admin non authentifiés refusés ; sourcemaps publiques refusées.
- `stateTrusted: true`, `integrityOk: true`, colonnes OCC/révision présentes, verrouillage de connexion, TOTP admin, sanctions et baux cron persistés.
- Aucun secret `.env` lu.

### `players[].gameId` dans `/api/matches`

- Le contrat actuel peut exposer le UID CODM aux anonymes ; les 32 matchs publics relevés ont toutefois `gameId: null` pour tous leurs joueurs.
- Le champ est utilisé comme repère stable dans l'interface de match et le commentaire serveur le considère public.
- **Décision de cette passe : aucun changement de contrat public.** Retirer ou conditionner ce champ demande une décision produit/vie privée et des tests de compatibilité, pas un correctif silencieux dans ce lot.

## 5. Restes à traiter hors de ce lot

| Priorité | Sujet | État / déblocage requis |
|---|---|---|
| P1 | Corrections locales non déployées | Relecture du diff, demande explicite de commit/push, identité Git `Coyd111` vérifiée |
| P1 | Audit admin réel | Identifiants admin dédiés et TOTP ; aucun accès supposé |
| P1 | `supabase/migrate-rls-live.sql` | Migration RLS complète, sauvegarde et procédure de rejeu/rollback |
| P1 | Données de recette `AUDIT*` | Sauvegarde Supabase, inventaire explicite puis anonymisation/nettoyage validé |
| P1 | `auditAdmin2faStore` | Toujours non câblé ; décision et test séparés |
| P2 | Notification visuelle PWA | Rejouer dans un navigateur où la permission est réellement accordée |
| P2 | Adresse professionnelle AJ-10 | Domaine/boîte officielle à fournir ; Gmail conservé honnêtement |
| Hors périmètre | FedaPay réel | Autorisation, environnement, sens, montant, transaction et callbacks explicites |

## 6. Après déploiement

Rejouer sans retry :

```powershell
$env:ZOYD_ALLOW_LIVE_TESTS='1'
pnpm test:e2e:live-ui -- --retries=0
pnpm test:e2e:live -- --retries=0
```

Vérifier spécifiquement la 404 statique (HTTP 404 + `main h1`), `/auth/inexistant` et `/mj/inexistant`, les nouveaux caches SW, l'absence de double enregistrement, les 14 structures publiques et le parcours joueur avec suppression effective du compte. Ne pas déployer avec un autre remote que `https://github.com/Coyd111/Zoyd`.
