# Audit structurel exhaustif — 2026-12-11

## 1. Cadre et garanties

- **Commit audité :** `5bb32f1` (`fix(app): corriger l'audit joueur production`).
- **Périmètre :** les **622 fichiers suivis par Git**, soit environ **126 205 lignes textuelles**, lignes vides comprises.
- **Inventaire fichier par fichier :** `docs/audit-structure-inventaire-2026-12-11.csv` — 622 chemins uniques, classification et preuve d’usage pour chacun.
- **Exclus volontairement :** `node_modules/`, `dist/`, les rapports générés et autres artefacts locaux. Les fichiers `.env` et `.env.server` n’ont pas été lus.
- **Méthode :** graphe des imports statiques et dynamiques, points d’entrée Vite/Node/Vitest/Playwright, références textuelles, conventions des plateformes, recherche de symboles, vérification manuelle des candidats et comparaison SHA-256 des doublons exacts.
- **Aucun fichier de code n’a été modifié, déplacé ou supprimé pendant cet audit.** Seuls ce rapport et son inventaire CSV ont été ajoutés.

Cet audit est statique. Il ne comprend ni interrogation de Supabase, ni test FedaPay, ni action sur les données de production.

## 2. Synthèse

| Constat | Résultat |
|---|---:|
| Fichiers suivis inventoriés | **622 / 622** |
| Fichiers atteignables depuis les deux points d’entrée de production | **225** |
| Modules backend de production atteignables | **46 / 46** |
| Cycles d’imports backend | **0** |
| Cycles statiques frontend liés aux types API/stores | **3** |
| Fichiers de tests Vitest | **179** |
| Fichiers Playwright, support compris | **44** |
| Assets/fichiers publics utilisés ou imposés par convention web | **65 / 65** |
| Doublons exacts hors archives de recherche et lockfile | **0** |
| Fichier directement candidat à suppression avec forte confiance | **1** |
| Primitives UI mortes au runtime mais verrouillées par un test | **7** |
| Dépendances Radix sans aucun usage | **18** |
| Dépendances Radix supplémentaires liées uniquement à ces primitives | **4** |
| Avertissements `no-unused-vars` dans le code serveur de production | **246 dans 19 fichiers** |

**Conclusion :** le projet ne contient pas une grande quantité de modules backend abandonnés. La dette principale est la **logique morte à l’intérieur de fichiers utilisés**, les **reliques de design system**, les **dépendances non nettoyées**, les **fichiers surdimensionnés** et une **organisation frontend incomplètement migrée vers les features**.

## 3. Fichiers réellement inutilisés ou redondants

### 3.1 Candidat à suppression avec forte confiance

#### `src/app/components/trust/TrustScoreBadge.tsx`

- 136 lignes.
- Aucun importeur de production.
- Aucun importeur de test et aucun test n’exige son existence.
- Les autres mentions sont des commentaires ou de la documentation, pas des consommateurs.
- **Verdict : fichier réellement inutilisé.** Suppression possible dans le premier lot de nettoyage, avec mise à jour du commentaire de `src/app/lib/trustPalette.ts` qui le cite encore.

### 3.2 Morts au runtime, mais verrouillés par un test

| Fichier | Lignes | Situation |
|---|---:|---|
| `src/app/components/ui/Alert.tsx` | 80 | Aucun importeur de production |
| `src/app/components/ui/Form.tsx` | 184 | Aucun importeur de production |
| `src/app/components/ui/Label.tsx` | 24 | Importé seulement par `Form.tsx`, lui-même inutilisé |
| `src/app/components/ui/Separator.tsx` | 28 | Aucun importeur de production |
| `src/app/components/ui/Table.tsx` | 133 | Aucun importeur de production |
| `src/app/components/ui/Toggle.tsx` | 58 | Aucun importeur de production |
| `src/app/components/ui/Tooltip.tsx` | 75 | Aucun importeur de production |

`src/lib/design-system-invariants.test.ts`, lignes 79 à 93, exige explicitement l’existence de chacun de ces fichiers.

**Verdict :** ils sont bien inutilisés par le produit, mais leur suppression doit être accompagnée d’une décision sur le design system et d’une mise à jour du test. Il ne faut pas conserver des composants uniquement pour satisfaire un test d’inventaire, ni supprimer le test sans comprendre cette intention.

**Option recommandée dans le cadre d’un nettoyage complet :** retirer ces sept primitives, limiter le test aux briques réellement utilisées et supprimer ensuite les quatre dépendances qui ne servent qu’à elles : `react-label`, `react-separator`, `react-toggle`, `react-tooltip`.

### 3.3 Redondances ou suppressions conditionnelles

| Élément | Constat | Condition avant action |
|---|---|---|
| `public/sw-register.js` | Utilisé par `index.html`, mais redondant avec `useServiceWorker.ts`, qui enregistre aussi `/sw.js` | Retirer ensemble le script dans `index.html` et le fichier, puis effectuer un smoke test PWA, mise à jour et notifications |
| `src/app/components/ui/utils.ts` | Duplique exactement la fonction `cn` de `src/lib/utils.ts` | Rediriger les imports `./utils` des primitives vers l’implémentation partagée, puis supprimer ce fichier |
| `src/app/stores/index.ts` | Barrel de 71 lignes sans consommateur, documenté comme surface publique interne | Décider si cette convention est voulue ; dans cette application privée, la suppression est préférable à une migration artificielle des imports vers le barrel |
| `supabase/migrate-rls-live.sql` | Ancien script one-shot, incomplet par rapport au schéma actuel, mais encore utile pour rejouer certaines RLS de façon idempotente | **Ne pas supprimer avant** d’avoir une migration RLS complète et rejouable ou une section équivalente dans `schema.sql` |
| `scripts/archive/button-conversion/convert-buttons.mjs` + `scripts/archive/button-conversion/button-specs/*.json` | 1 script et 47 specs de migration, ARCHIVÉS ; conversion terminée, outil non fiable comme gate CI | Conservés pour traçabilité ; `scripts/update-button-ratchet.mjs` reste actif |
| `competitor-profiles/**` | 17 fichiers de recherche sans lien avec le runtime | Emplacement final retenu : `competitor-profiles/` (auto-référencé par `_summary.md` et `danxo.md`) ; conserver, pas de suppression |

### 3.4 Faux positifs à conserver

- `public/sw.js` : véritable service worker.
- `src/vite-env.d.ts` et `server/utils.d.mts` : déclarations TypeScript consommées implicitement.
- `src/styles/fonts.css`, `tailwind.css`, `theme.css` : chaîne d’imports CSS depuis `src/styles/index.css`.
- `public/404.html`, `public/robots.txt`, `public/.well-known/security.txt` : conventions de déploiement et du web, sans import nécessaire.
- `shared/match-status.json` : contrat isomorphe frontend/backend verrouillé par test.
- `pnpm-workspace.yaml` : porte `nodeLinker`, les overrides et `allowBuilds` malgré son nom.
- Les legacy de statuts, numéros de téléphone, preuves, dettes de tournois et secrets TOTP : compatibilité et reprise de données, pas code mort.
- Les tests qui semblent redondants par leur nom couvrent des scénarios différents ; aucun fichier de test orphelin n’a été trouvé.

## 4. Dépendances à nettoyer

### 4.1 Dix-huit dépendances sans aucun usage détecté

Les paquets suivants sont déclarés dans `package.json`, mais n’ont aucune occurrence d’import dans `src/`, `server/`, `shared/`, `scripts/` ou `e2e/` :

- `@radix-ui/react-accordion`
- `@radix-ui/react-alert-dialog`
- `@radix-ui/react-aspect-ratio`
- `@radix-ui/react-avatar`
- `@radix-ui/react-checkbox`
- `@radix-ui/react-collapsible`
- `@radix-ui/react-context-menu`
- `@radix-ui/react-dropdown-menu`
- `@radix-ui/react-hover-card`
- `@radix-ui/react-menubar`
- `@radix-ui/react-navigation-menu`
- `@radix-ui/react-popover`
- `@radix-ui/react-radio-group`
- `@radix-ui/react-scroll-area`
- `@radix-ui/react-select`
- `@radix-ui/react-slider`
- `@radix-ui/react-switch`
- `@radix-ui/react-toggle-group`

### 4.2 Quatre dépendances conditionnées aux primitives mortes

- `@radix-ui/react-label`
- `@radix-ui/react-separator`
- `@radix-ui/react-toggle`
- `@radix-ui/react-tooltip`

Après retrait des sept primitives de la section 3.2, **22 des 25 paquets Radix** pourraient être supprimés. Les trois qui restent nécessaires sont `react-dialog`, `react-slot` et `react-tabs`.

Cette opération réduit la surface d’installation et de supply-chain. Elle ne doit pas être présentée comme une réduction du bundle actuel : ces paquets ne sont déjà pas importés dans le bundle de production.

### 4.3 Dépendances à ne pas retirer sur la seule analyse d’imports

- `typescript` reste nécessaire à l’écosystème `@typescript-eslint` ; `typescript7` est utilisé explicitement par le script de typecheck. Les deux versions ont donc des rôles distincts.
- `@types/react`, `@types/react-dom`, `eslint` et les outils appelés par CLI n’ont pas besoin d’être importés par le code métier.

## 5. Code mort dans des fichiers utilisés

### 5.1 Imports et variables inutilisés côté serveur

Une exécution d’ESLint avec `no-unused-vars` réactivé sur les modules serveur de production produit **246 constats dans 19 fichiers** :

| Zone | Constats | Lecture |
|---|---:|---|
| `server/realtime-server.mjs` | **186** | Principalement des imports devenus inutiles après l’extraction des routes |
| Autres fichiers serveur et routes | **60** | Imports, variables de catch, constantes et helpers locaux à examiner |

Le point d’entrée contient notamment de nombreux imports de `persistence`, des moteurs et du temps réel qui ne sont plus appelés dans ce fichier.

**Action recommandée :** nettoyer d’abord les imports manifestement inutilisés, puis examiner séparément les constantes et helpers métier. Une constante inutilisée dans un moteur financier peut signaler une fonctionnalité non câblée ; elle ne doit pas être effacée automatiquement.

Le lint serveur désactive actuellement `no-unused-vars`, ce qui explique l’accumulation. Après nettoyage, une règle adaptée doit être réactivée pour empêcher la récurrence, avec des options explicites pour les erreurs de catch intentionnellement ignorées.

### 5.2 Fonction de sécurité non câblée — ne pas traiter comme simple nettoyage

`server/routes/admin.mjs` contient :

- `auditAdmin2faStore`, jamais appelée ;
- `readPersistedAdmin2faRows`, appelée seulement par cette fonction morte.

Cette chaîne implémente un contrôle de cohérence des secrets 2FA au démarrage. Deux choix sont possibles :

1. **Refactor strictement neutre :** supprimer la chaîne morte dans un commit explicite ;
2. **Correction de sécurité :** la câbler au démarrage, ce qui change le comportement en cas de secrets illisibles.

Cette décision doit être prise séparément du nettoyage structurel. Elle ne doit pas disparaître silencieusement dans une suppression de code mort.

Autre exemple sans ambiguïté : `decGauge` dans `server/metrics.mjs` n’a aucun consommateur.

### 5.3 Configuration dormante

Dans `vite.config.ts` :

- `figmaAssetResolver` n’a aucun import `figma:asset/` à résoudre et `src/assets/` n’existe pas ;
- `assetsInclude: ['**/*.svg', '**/*.csv']` ne correspond à aucun asset importé depuis `src/` ;
- `excludeHeavyPublicDirs(['raw_unity'])` doit en revanche être conservé comme garde-fou conditionnel pour les assets locaux ignorés.

Dans `tsconfig.node.json` :

- `vitest.config.ts` est inclus alors que le fichier réel est `vitest.config.mjs` ;
- le script CI `typecheck` ne lance que `tsconfig.app.json`, pas `tsconfig.node.json`.

### 5.4 Helpers E2E inutilisés

Les fichiers E2E sont tous utiles ou structurellement requis, mais quelques exports internes n’ont pas de consommateur :

- `creerMatch`, `creerTournoi`, `creerSaisonLigue` dans `e2e/ui/support/fixtures.ts` ;
- `waitForOpacities` dans `e2e/ui/support/session.ts`, utilisé seulement dans son propre fichier et sans besoin d’être exporté.

## 6. Dette d’organisation

### 6.1 Frontend

Points positifs :

- toutes les pages déclarées et toutes les features actuelles sont atteignables ;
- les lazy imports sont correctement identifiés ;
- tous les stores, hooks et modules `lib` sont consommés, hors exceptions déjà listées ;
- aucun module de `features/match`, `tournament`, `league` ou `br` n’est orphelin.

Dette principale :

- coexistence de nombreuses pages dans `src/app/pages/` avec seulement quatre domaines migrés dans `src/features/` ;
- primitives UI et composants génériques mélangés sous `src/app/components/` ;
- contrats API et stores qui se référencent mutuellement ;
- plusieurs pages dépassant 800 à 1 100 lignes : `MatchDetailPage`, `ParametresPage`, `CreateMatchPage`, `WalletPage`, `MatchActions`, `RegisterPage` ;
- classements public et authentifié qui partagent une partie de leur présentation, mais doivent conserver des sources de données distinctes.

Trois cycles statiques ont été détectés :

- `walletApi.ts` ↔ `walletStore.ts` ;
- `socialApi.ts` ↔ `friendsStore.ts` ;
- `matchApi.ts` ↔ `matchStore.ts`.

Ils reposent sur des imports de types dans les API et ne constituent pas des cycles d’exécution. Les types doivent néanmoins être déplacés dans des modules feuilles pour obtenir une direction de dépendances claire : **types ← API ← store ← UI**.

### 6.2 Backend

Le backend est entièrement rattaché au point d’entrée et sans cycle, mais plusieurs fichiers concentrent trop de responsabilités :

- `server/persistence.mjs` : environ 5 300 lignes et 144 exports ; comptes, sessions, argent, idempotence, chat, social, notifications, push, snapshots, sanctions, 2FA et seed ;
- `server/match-engine.mjs` : environ 2 200 lignes ;
- `server/tournament-engine.mjs` : environ 1 900 lignes ;
- `server/league-engine.mjs` et `br-engine.mjs` : environ 1 300 lignes chacun ;
- `server/routes/admin.mjs` : environ 1 080 lignes, avec accès Supabase, export CSV, logique 2FA et orchestration financière ;
- `server/routes/wallet.mjs` : environ 580 lignes, avec une orchestration de retrait particulièrement sensible ;
- `server/cron.mjs` : environ 1 040 lignes de tâches de plusieurs domaines.

Les invariants d’argent, d’OCC, d’idempotence, de mutex et de 2FA sont documentés et fortement testés. La réorganisation doit donc privilégier des **extractions avec façades de compatibilité**, jamais une réécriture des algorithmes de règlement.

### 6.3 Tests couplés aux chemins actuels

Plusieurs tests lisent directement le source ou les dossiers :

- `server/routes-rate-limit-invariant.test.mjs` scanne `server/routes/` de façon non récursive ;
- `server/schema-coverage.test.mjs`, `state-revision.test.mjs`, `occ-revision-invariant.test.mjs` et `health-version.test.mjs` lisent `server/persistence.mjs` ;
- `server/snapshot-in-mutex.test.mjs` lit plusieurs routes par leur chemin ;
- `src/lib/legal-mirror.test.ts` lit les moteurs et `server/utils.mjs` ;
- `src/app/lib/api-contract.test.ts` compare les appels frontend aux fichiers de `server/routes/` ;
- plusieurs tests lisent `render.yaml`, `vercel.json`, `index.html`, `supabase/schema.sql` et `scripts/prod-inspect.mjs`.

**Conséquence :** les chemins publics actuels doivent rester valides pendant la migration, au moyen de façades/réexports, et les tests structurels doivent être adaptés dans le même lot que tout déplacement définitif.

## 7. Architecture cible réaliste

La cible n’est pas une réécriture big-bang. Elle conserve les points d’entrée, les URLs publiques et les API internes pendant la migration.

```text
src/
├─ main.tsx
├─ app/
│  ├─ App.tsx
│  ├─ routes.tsx
│  ├─ layouts/                 # shell global uniquement
│  ├─ components/              # erreurs, session, SEO, navigation globale
│  ├─ hooks/                   # bootstrap global
│  └─ lib/                     # client HTTP, realtime, purge de session
├─ components/
│  └─ ui/                      # primitives réellement utilisées
├─ features/
│  ├─ auth/
│  ├─ wallet/
│  ├─ match/
│  ├─ tournament/
│  ├─ br/
│  ├─ league/
│  ├─ ranking/
│  ├─ profile/
│  ├─ social/
│  ├─ chat/
│  ├─ earnings/
│  ├─ legal/
│  ├─ admin/
│  ├─ notifications/
│  └─ codm-news/
│     └─ …/                    # pages, components, api, store, types selon besoin
├─ lib/                        # utilitaires frontend purs et partagés
└─ styles/

server/
├─ realtime-server.mjs         # composition HTTP/socket/bootstrap, pas logique métier
├─ routes/                     # adaptateurs HTTP ; chemins conservés pendant migration
├─ services/                   # orchestrations retrait/admin, sans parsing HTTP
├─ persistence.mjs             # façade publique temporaire puis API explicitement choisie
├─ persistence/                # chat, push, social, notifications, sanctions, etc.
├─ modules/                    # match, tournament, league, BR, wallet, admin…
├─ cron.mjs                    # enregistrement des tâches
├─ cron/                       # tâches par domaine
└─ …                           # infrastructure existante, déplacée seulement si utile
```

Règles de dépendances :

1. `app` compose les features ; une feature ne doit pas importer une page de `app`.
2. Les types partagés sont des feuilles sans import de store ou d’API.
3. Une API peut dépendre des types ; un store peut dépendre de l’API ; l’inverse est interdit.
4. Les composants UI ne connaissent ni les stores ni les endpoints métier.
5. Les routes serveur gèrent la session, le quota, la validation et la réponse HTTP ; les services/moteurs portent l’orchestration.
6. `persistence` ne doit jamais importer `payment-engine` ou une route ; les helpers pays/téléphone restent des feuilles pour éviter un cycle.
7. Toute écriture d’argent continue de passer par `updateWalletSnapshot` et les mécanismes OCC/idempotence actuels.
8. Les chemins de `public/`, les URLs d’API et les contrats front/backend restent stables.
9. Les façades réexportent directement les fonctions, sans wrappers ; les sous-modules ne réimportent jamais leur propre façade et chaque singleton garde un propriétaire unique.

Il n’est pas utile de déplacer `public/`, `e2e/`, les configurations racine ou toutes les infrastructures serveur uniquement pour obtenir une arborescence plus esthétique. La refonte ne doit introduire ni monorepo, ni Express/Nest, ni conversion TypeScript du backend, ni nouvel event bus ou abstraction de repository sans besoin séparé et démontré.

## 8. Plan d’exécution par lots

### Lot 0 — validation des décisions

- Confirmer le retrait des sept primitives UI et la mise à jour du test d’inventaire.
- Décider si `stores/index.ts` est supprimé ou adopté réellement.
- Traiter séparément la décision de câblage/suppression d’`auditAdmin2faStore`.
- Traiter séparément la consolidation RLS avant tout archivage de `migrate-rls-live.sql`.

### Lot 1 — hygiène sans déplacement et faible risque

- Supprimer `TrustScoreBadge.tsx` et son commentaire obsolète.
- Retirer les 18 dépendances Radix sans usage et régénérer le lockfile.
- Supprimer le resolver Figma et `assetsInclude` dormants, en conservant le garde-fou `raw_unity`.
- Unifier `cn` sur `src/lib/utils.ts`, puis retirer `src/app/components/ui/utils.ts`.
- Nettoyer les imports manifestement inutilisés de `realtime-server.mjs` et les imports sûrs des routes.
- Ne pas toucher aux constantes ou helpers financiers douteux dans ce lot.

### Lot 2 — fin du code mort frontend et garde-fous

- Après validation, retirer les sept primitives UI mortes et leurs quatre dépendances.
- Adapter `design-system-invariants.test.ts` aux composants réellement maintenus.
- Trancher le barrel `stores/index.ts`.
- Extraire les types `wallet`, `social` et `match` pour supprimer les trois cycles statiques.
- Nettoyer les helpers E2E non consommés.
- Réactiver un contrôle `no-unused-vars` adapté au serveur et corriger l’inclusion/typecheck de configuration.
- Avant tout déplacement couplé à un test textuel, faire lire au test la façade **et** l’implémentation via un manifeste explicite, avec un contrôle négatif prouvant que l’invariant reste détecté.
- Ajouter un contrôle de surface des futures façades et du graphe : modules atteignables, absence de cycles et règles de dépendances interdites.

### Lot 3 — extraction de code pur, sans renommage massif

- Extraire les sous-vues des plus grosses pages en conservant leurs chemins publics.
- Extraire l’export CSV de `routes/admin.mjs` vers un module dédié, avec réexport temporaire pour ses tests.
- Ajouter avant toute modification un test miroir entre `server/payout-countries.mjs` et `src/lib/payoutOperators.ts`.
- Extraire uniquement les helpers **sans I/O** des moteurs, dans l’ordre BR → league → tournament → match : catalogues, normalisation, bracket, classement et calculs de payout.
- Ne pas extraire à ce stade les fonctions qui touchent aux comptes, wallets, mutex, Supabase, reprises de dettes ou settlements.

### Lot 4 — migration frontend par domaine

- Migrer un domaine à la fois vers `features/`, dans l’ordre BR → league → tournament → match, puis les autres domaines selon leur couplage réel.
- Mettre à jour le routeur lazy, les imports et les tests dans le même commit.
- Conserver toutes les URLs, les redirections accentuées, le chargement synchrone landing/login et `lazyWithRetry`.
- Factoriser la présentation des classements sans fusionner les sources publiques et authentifiées.
- Vérifier les deep links et le graphe de chunks après chaque slice, notamment l’isolation de `recharts`.
- Ne pas déplacer en même temps que les pages les mécanismes sensibles `apiClient`, `sessionReset`, `sessionPurge`, `realtimeClient` et `socketConnectionStore`.

### Lot 5 — strangulation de `persistence.mjs`, un agrégat par commit

- Commencer par les normalisateurs purs, puis chat, social/notifications, sessions, modération et collections d’état ; traiter utilisateurs, wallets, idempotence et bootstrap financier **en dernier**.
- Garder `persistence.mjs` comme façade de **réexports directs**, sans wrappers et sans dupliquer les Maps ou registres dans la façade.
- Chaque Map/registre doit avoir un seul module propriétaire ; un sous-module ne doit jamais réimporter sa propre façade.
- Étendre `schema-coverage` et les autres tests structurels aux nouveaux modules avant d’y déplacer des accès base, afin de ne pas réduire silencieusement leur couverture.
- Préserver littéralement `ecrireUserRow`, la relecture fraîche et le rejeu OCC, le refus de ressusciter une ligne supprimée, `updateWalletSnapshot` et son rollback, les clés d’idempotence, leur réhydratation et les notifications wallet.
- Ne pas combiner une extraction du cœur de persistance avec une réécriture de moteur, de retrait ou de cron.

### Lot 6 — orchestrations stateful, settlements et cron en dernier

- Extraire progressivement la logique de `routes/admin`, du plus pur au plus sensible : CSV, lectures, signalements, magasin 2FA, puis award/litiges/annulations.
- Pour wallet, commencer par les lectures et la vérification ; extraire **le retrait en dernier**, comme une machine à états complète et non fonction par fonction.
- Préserver exactement l’ordre validation → idempotence dans le mutex → débit sous mutex → appel FedaPay hors mutex → `pending_review` si l’issue est incertaine → remboursement idempotent seulement si le payout est prouvé non envoyé → réponse autoritaire.
- Extraire ensuite les parties stateful des moteurs dans l’ordre cycle de vie → litiges → settlement → reprises → automation/cron, un domaine à la fois.
- Ne pas modifier simultanément `cron.mjs` et les API de recovery qu’il consomme.

### Lot 7 — archives et finition

- Archiver la conversion des boutons et mettre à jour `docs/architecture.md`.
- Consolider le service worker après smoke test PWA.
- Décider l’emplacement final des archives de recherche sans les supprimer.
- Supprimer les façades devenues inutiles seulement lorsque plus aucun test ni importeur ne les exige ; une façade peut aussi rester comme API publique explicitement choisie.

## 9. Défauts découverts à traiter hors refactor structurel

Ces points ne doivent pas être noyés dans des commits de déplacement :

1. **2FA admin :** contrôle de démarrage `auditAdmin2faStore` présent mais non appelé.
2. **Supabase :** l’ordre de certaines sections RLS de `schema.sql` et la couverture de `login_attempts`, `user_reports`, `user_sanctions` doivent être vérifiés ; `migrate-rls-live.sql` est partiel mais idempotent.
3. **Outillage live :** `scripts/prod-walkthrough.mjs` contient des identifiants de test littéraux ; les paramétrer et les renouveler sans jamais les recopier dans un rapport.
4. **Miroirs métier :** pays/opérateurs de payout et certaines constantes BR n’ont pas de test croisé frontend/backend équivalent à ceux des montants et statuts.
5. **Solde animé et nom accessible :** pendant l’animation de `AnimatedNumber`, le texte visible du solde peut différer de l’`aria-label` du lien portefeuille (WCAG 2.5.3). Observé une fois par l’audit UI, non reproduit au retry ; à corriger hors refactor en alignant le nom accessible sur la valeur affichée ou en désactivant l’animation pour les technologies d’assistance.

## 10. Vérifications obligatoires à chaque lot

### Après chaque petit commit

- TypeScript `tsconfig.app.json` et `tsconfig.node.json` ;
- ESLint des fichiers touchés, puis lint complet avant clôture du lot ;
- tests ciblés du domaine ;
- revue du diff pour vérifier qu’aucun changement de logique ne s’est glissé dans un déplacement.

### À la clôture de chaque lot

- suite Vitest complète ;
- build Vite ;
- `node scripts/audit-public-bundle.mjs` après un build avec sourcemap si le bundle ou les dépendances changent ;
- E2E API et UI pour les routes, l’authentification, le portefeuille, le temps réel et les déplacements de pages ;
- smoke test PWA/notifications pour le service worker ;
- installation propre avec lockfile figé pour toute modification de dépendances.

Le dernier état vérifié du commit audité avant cette phase était de **179 fichiers et 1 687 tests Vitest réussis**, avec build Vite réussi. Les typechecks `tsconfig.app.json` et `tsconfig.node.json`, ainsi que le lint complet `src server e2e scripts --max-warnings 0`, ont été relancés pendant cet audit et réussissent. La suite Vitest complète n’a pas été relancée, aucun code n’ayant été modifié.

Aucun test live de production ne doit être déclenché implicitement. Aucun dépôt, retrait ou appel FedaPay réel ne fait partie de ce chantier.

## 11. Prochaine étape recommandée

Commencer par le **Lot 1**, limité au nettoyage à faible risque et sans déplacement de modules métier. Il produira déjà un dépôt plus lisible et une base plus fiable pour la réorganisation, tout en laissant les décisions de design system, de 2FA et de RLS explicitement séparées.
