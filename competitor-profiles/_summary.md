# Veille concurrentielle — synthèse

**Date** : 2026-11-26  
**Concurrent profilé** : [DANXO](danxo.md)

## Paysage

DANXO est un concurrent direct sur les défis, le classement et les tournois CODM au Bénin, avec un modèle différent de ZOYD : gratuit, sans pari, multi-jeux et fortement local. Son offre publique est déjà détaillée et dynamique ; la réalisation des parcours authentifiés et la rétention ne sont pas auditées.

## Comparaison rapide

| Critère | DANXO | ZOYD |
|---|---|---|
| Promesse dominante | L'arène gratuite des gamers du Bénin | L'infrastructure compétitive CODM avec wagers et arbitrage |
| Jeux | 8 | CODM |
| Classement | Elo, saisons, villes, pays, badges | Elo et grades |
| Monétisation visible | Paiements partenaires hors plateforme | Wallet ZC et FedaPay, encore en sandbox |
| Croissance intégrée | Parrainage attribué, images de partage, notifications | À comparer dans une étude acquisition dédiée |
| JS connexion mobile | 346,4 Ko | 307,5 Ko |
| Total connexion mobile | 770,7 Ko | 485,6 Ko |

## Trois enseignements

1. **La menace principale est produit et distribution, pas technique.** DANXO charge davantage de JS et d'images que ZOYD sur les pages mesurées, mais son positionnement gratuit/local/multi-jeux est très simple à adopter.
2. **La spécialisation de ZOYD reste défendable.** Matchs jusqu'au 5v5, BR, arbitrage rémunéré et Mobile Money sont distinctifs ; ils doivent être expliqués sans complexifier inutilement le premier contact.
3. **Le cadre du wager doit être clarifié avant le lancement réel.** DANXO affirme dans ses règles que les jeux d'argent sont réservés à l'État au Bénin. Cette affirmation doit être vérifiée juridiquement, et non reprise comme un fait établi par ce rapport.

## Prochaines actions proposées

1. Reprendre l'optimisation JavaScript de ZOYD avec les chunks mesurés comme point de départ.
2. Examiner séparément le premier écran de connexion et son LCP texte, sans régressions visuelles.
3. Faire une revue juridique indépendante du modèle wager avant les clés FedaPay live.
4. Réaliser un second relevé après les tournois DANXO des 28 et 30 novembre, sans créer de compte ni automatiser de mutation.
5. Ne lancer ni multi-jeux, ni classement par ville, ni mode gratuit sur la seule base de ce scan : ce sont des hypothèses produit à valider avec les utilisateurs.

## Preuves

Le profil détaillé et toutes les captures/sources datées sont dans [`danxo.md`](danxo.md) et `raw/danxo/2026-11-26/`.
