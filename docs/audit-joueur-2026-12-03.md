# Audit joueur de production — 2026-12-03

Site audité : `https://zoyd.vercel.app`.

Parcours effectué comme un joueur CODM : inscription complète, configuration du profil, serment d'intégrité, création d'un wager, portefeuille, tournois, BR, BR League, classements, chat, gains, paramètres, pages légales, connexion et mot de passe oublié.

**Aucun paiement réel n'a été effectué.** Le compte de test a été déconnecté à la fin.

## Défauts prioritaires

### AJ-01 — P1 : pays et téléphone incompatibles acceptés à l'inscription, puis refusés au retrait

À l'inscription, un compte peut être créé avec le pays **Bénin** et un numéro ivoirien `+225 07 00 00 00 00`.

Dans la modale **Retirer mes gains** :

- le numéro est réaffiché sous une forme incorrectement groupée : `+22 50 70 00 00 00 0` ;
- il est déclaré invalide : « Format attendu : +229 suivi de 10 chiffres ».

Le site accepte donc des informations à l'inscription qu'il refuse ensuite au moment de récupérer de l'argent.

### AJ-02 — P1 : la page d'accueil annonce « 0 % paiements honorés »

La section de preuves sociales affiche `0 ZC distribués` et **`0 % paiements honorés`**.

L'API publique renvoie :

```json
{
  "matchesPlayed": 5,
  "payoutRate": 0,
  "players": 12,
  "zcDistributed": 0
}
```

Le calcul serveur prévoit `100` lorsqu'il n'y a aucun retrait. La valeur `0` indique donc l'existence de retraits enregistrés, mais aucun honoré. Il faut distinguer les données de test d'un éventuel incident de paiement réel, et ne pas présenter cette métrique avec un échantillon nul ou non représentatif.

### AJ-03 — P1 fonctionnel : le profil public d'un autre joueur est pratiquement inaccessible

`/profil/AUDIT02`, champion du tournoi terminé visible sur le site, affiche :

> PROFIL PUBLIC INDISPONIBLE — « Ce joueur n'a pas encore assez d'activité sur ZOYD pour afficher un profil public complet. »

Or AUDIT02 a visiblement une activité : tournoi terminé, trois victoires et une première place.

Le parcours social « consulter un joueur, vérifier sa fiabilité, l'ajouter » est bloqué pour un tiers non-ami.

### AJ-04 — P2 : « 0 ZC distribués » contredit l'activité visible

La page d'accueil affiche `0 ZC distribués`, alors que le tournoi public `T-MJ-MWJ5RZ3E` montre une cagnotte de **76 ZC**, un champion **AUDIT02** et une date de fin au 16/11/2026.

La statistique additionnait uniquement `stats.totalEarnings`, qui ne reflétait pas les récompenses tournoi dans les données observées.

### AJ-05 — P2 : des données de test sont visibles en production

Un nouveau joueur rencontre notamment :

- un salon BR organisé par **AUDIT01**, annulé ;
- un tournoi remporté par **AUDIT02**, avec **AUDIT03** et d'autres comptes de test ;
- d'anciens messages attribués à **JOUEUR SUPPRIMÉ** ;
- des statistiques publiques influencées par ces données.

L'anonymisation des joueurs supprimés fonctionne, mais l'ensemble donne l'impression d'un environnement de recette laissé en ligne.

### AJ-06 — P2 : compteurs de tournois difficiles à comprendre

La page tournois affiche `TOURNOIS VISIBLES : 3`, `PLACES OUVERTES : 0`, `A GAGNER : 0 ZC`, puis `AUCUN TOURNOI OUVERT` dans l'onglet principal.

Les archives expliquent probablement le compteur global, mais « visibles » ne l'indique pas clairement.

### AJ-07 — P2 : Verdansk est à la fois confirmé et « non confirmé »

La veille CODM annonce Verdansk comme nouveauté vérifiée de la saison 10, tandis que la page BR affiche `Verdansk · 100 j. · (non confirmé)`.

En réalité, c'est le **plafond de 100 joueurs** qui n'est pas confirmé, pas l'existence de la carte.

## Défauts mineurs

### AJ-08 — Erreur console pour chaque visiteur anonyme

La page publique appelait `/api/auth/me`, qui répondait `401`. C'est attendu sans session, mais produit une erreur console dès l'arrivée sur le site.

### AJ-09 — Erreur de connexion affichée deux fois

Avec un mauvais mot de passe, le message apparaissait dans le bloc d'erreur du formulaire et dans une notification.

### AJ-10 — Contact officiel toujours sur Gmail

Les mentions et l'assistance utilisent `coyd2976@gmail.com`.

### AJ-11 — Réinitialisation du mot de passe : confirmation d'envoi à renforcer

Le formulaire passe à la saisie du code à huit chiffres, mais aucune confirmation persistante n'indique clairement où le code a été envoyé.

## Points réussis

- Inscription en trois étapes claire, avec appareil, contrôle, UID CODM, niveau et grades MJ/BR.
- Configuration des wagers très CODM : S&D, Hardpoint, Domination, Frontline, Control, BO1/BO3/BO5, score cible, restrictions d'armes et nombreuses cartes connues.
- Veille CODM riche, datée et sourcée.
- Publication d'un wager correctement bloquée avec un solde insuffisant.
- Contexte conservé vers le portefeuille : `required=50` et `returnTo=/mj/creer`.
- Répartition du pot et conversion `1 ZC = 10 FCFA` affichées clairement.
- Frais de retrait, retrait minimum et avertissements 18+ visibles.
- Opérateurs adaptés au Bénin : MTN MoMo, Moov Money et Celtiis.
- Règles BR de remboursement explicites.
- États vides honnêtes sur classements, gains, profil et BR League.
- Messages des comptes supprimés anonymisés.
- Options non disponibles annoncées honnêtement : OTP et connexion Google/téléphone « bientôt ».
- Pages légales accessibles et page 404 fonctionnelle.
- Serment d'intégrité complet en trois étapes, puis disparition de la bannière.
- Aucune erreur console bloquante pendant les parcours authentifiés, hors `401` initial anonyme.

## Limites de l'audit

- Aucun dépôt ou retrait FedaPay confirmé : pas d'argent réel engagé.
- Aucun wager publié, car le compte de test n'avait pas de ZC.
- Aucun match réel joué ni arbitrage effectué.
- Espace administrateur non audité dans ce parcours joueur.
- Réception des emails de réinitialisation non vérifiée.
- Tests sur appareil mobile physique non réalisés.
- Le panneau de notifications et certains clics d'onglets doivent être revérifiés manuellement : l'automatisation par coordonnées échouait parfois sur le site, les interactions ont donc été faites via le DOM.

## Compte de test laissé sur la plateforme

- Pseudo : `AuditZoyd2026`
- Email : `audit-zoyd-20261203@gmail.com`
- Serment d'intégrité signé.
- Aucun dépôt, aucun wager et aucun message public.
- Compte déconnecté à la fin.

Le mot de passe n'est pas consigné dans ce document versionné.

## Suivi du lot correctif — 2026-12-05

- **AJ-01 corrigé dans le code** : contrôle pays/numéro au client (inscription et paramètres) et au serveur (création et mise à jour de profil), avec tests dédiés.
- **AJ-02 corrigé publiquement** : le compteur « paiements honorés » a été retiré de l'accueil et du classement public ; il ne sera plus affiché avec un échantillon invalide.
- **AJ-03 corrigé** : la page profil public charge `/api/users/:id`, utilise le profil assaini par le serveur pour les non-amis et affiche un état introuvable/indisponible distinct.
- **AJ-04 corrigé partiellement** : le total `ZC distribués` tient désormais compte des transactions `prize_win` complètes en plus de `stats.totalEarnings`. La valeur en production dépendra des données effectivement présentes et du statut des retraits de test.
- **AJ-05 non corrigé par migration de données** : exige une sauvegarde puis une suppression ou anonymisation explicite des comptes/tournois/retraits de test en production. Cette opération n'a pas été exécutée automatiquement.
- **AJ-06 corrigé** : le compteur d'en-tête affiche « À rejoindre » et compte les tournois recrutant.
- **AJ-07 corrigé** : le libellé distingue explicitement le plafond non confirmé de l'existence de Verdansk.
- **AJ-08 corrigé** : `/api/auth/me?optional=1` répond `200 { user: null }` pour l'amorçage anonyme ; le client utilise cette voie.
- **AJ-09 corrigé** : une seule erreur visible pour un mot de passe incorrect.
- **AJ-10 non corrigé** : nécessite l’adresse professionnelle voulue par l’éditeur ; l’adresse Gmail ne peut pas être remplacée honnêtement sans domaine/boîte mail confirmée.
- **AJ-11 corrigé** : une confirmation persistante affiche le message serveur et l'identifiant saisi.

### Vérifications

- TypeScript `--noEmit` : OK pour `tsconfig.app.json` et `tsconfig.node.json`.
- ESLint sur les fichiers modifiés : OK.
- Suite complète : **179 fichiers / 1687 tests passent**.

### Action production restante pour AJ-05

1. Sauvegarder Supabase et les collections concernées.
2. Lister puis désactiver/anonymiser les comptes, tournois, salons et transactions de test (`AUDIT*` et apparentés).
3. Recalculer les statistiques publiques après nettoyage.

## Ordre de correction initialement conseillé

AJ-02 → AJ-01 → AJ-03 → AJ-04/AJ-05, puis AJ-06 à AJ-11.
