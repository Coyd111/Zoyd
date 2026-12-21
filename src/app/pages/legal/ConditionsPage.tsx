/**
 * ConditionsPage - conditions d'utilisation de ZOYD.
 *
 * Document legal statique : compte, matchs avec mises, depots, retraits,
 * litiges et regles de jeu. Rendu via LegalLayout.
 *
 * INVARIANT : c'est du CONTENU JURIDIQUE, versionne avec sa date de mise a
 * jour. Modifier le texte sans changer la date met en place une version
 * non tracee.
 * PIEGE : le texte mentionne les regles reelles de la plateforme. Toute
 * evolution metier (frais, delais, plafonds) doit etre refletee ici en
 * meme temps que dans le code.
 * PIEGE : la description SEO est passee au layout : elle doit correspondre
 * au contenu reel de la page.
 */
import React from 'react';
import { LegalLayout, LegalSection, ASSISTANCE } from './LegalLayout';
// PIEGE : le taux ZC -> FCFA n est PAS ecrit en clair dans ce texte.
// Il vient de la constante unique du front (`ZC_TO_FCFA`), elle-meme
// miroir verifie du serveur (`src/lib/format-mirror.test.ts`). Ecrire
// « 1 ZC = 10 FCFA » ici creerait une TROISIEME copie du taux, que
// personne ne mettrait a jour : les CGU finiraient par contredire la
// conversion reelle.
//
// La date de mise a jour ne bouge PAS : le texte AFFICHE est identique
// au caractere pres (« 1 ZC = 10 FCFA »), seule sa source change. La
// date versionne le CONTENU JURIDIQUE, pas le code qui l'ecrit.
import { ZC_TO_FCFA } from '../../../lib/utils';

const ConditionsPage: React.FC = () => (
  <LegalLayout
    title="Conditions d'utilisation"
    description="Conditions d'utilisation ZOYD : compte, matchs avec pass, dépôts, retraits Mobile Money, litiges et règles de jeu."
    path="/conditions"
    updatedAt="28 octobre 2026"
  >
    <LegalSection n="1" title="Qui édite ZOYD">
      <p>
        ZOYD est un service de matchs compétitifs Call of Duty: Mobile avec pass entre joueurs, édité à titre
        individuel et basé à {ASSISTANCE.city}. Contact : {ASSISTANCE.email} — WhatsApp {ASSISTANCE.whatsapp}{' '}
        ({ASSISTANCE.hours}).
      </p>
      <p>
        En créant un compte, tu acceptes sans réserve les présentes conditions ainsi que les règles des matchs
        décrites ci-dessous.
      </p>
    </LegalSection>

    <LegalSection n="2" title="Compte : 18 ans minimum">
      <p>
        L'inscription est strictement réservée aux personnes âgées de <strong className="text-white">18 ans ou plus</strong>.
        Un compte = une personne physique = un UID CODM. Les informations fournies (pseudo, email, téléphone, pays)
        doivent être exactes : le numéro Mobile Money utilisé pour les retraits doit être à ton nom.
      </p>
      <p>
        Il est interdit de prêter, louer, vendre ou partager ton compte. Tout multi-compte détecté entraîne la
        suspension des comptes concernés et l'annulation des récompenses frauduleuses.
      </p>
    </LegalSection>

    <LegalSection n="3" title="Monnaie et dépôts">
      <p>
        La monnaie de la plateforme est le <strong className="text-white">ZC : 1 ZC = {ZC_TO_FCFA} FCFA</strong>. Les dépôts se
        font via FedaPay et les opérateurs Mobile Money selon ton pays : MTN, Moov, Celtiis (Bénin) ; MTN, Moov,
        Orange, Wave (Côte d'Ivoire) ; Orange, Wave (Sénégal) ; Moov, Togocel (Togo).
      </p>
      <p>
        Un dépôt validé crédite ton <strong className="text-white">solde cash</strong>. Les bonus éventuels (ZC offerts)
        sont utilisables pour jouer mais <strong className="text-white">non retirables</strong>.
      </p>
    </LegalSection>

    <LegalSection n="4" title="Règles des matchs avec pass">
      <p>
        Pour publier ou rejoindre un match avec pass, ton pass est bloqué sur ton solde. La dotation
        réelle vaut <strong className="text-white">pass × nombre de joueurs inscrits</strong> — seuls les montants
        réellement versés sont redistribués. À la validation du résultat, une commission d'arbitrage de{' '}
        <strong className="text-white">2 %</strong> est prélevée sur la dotation, le reste revient au gagnant.
      </p>
      <p>
        Un résultat ne peut être validé que si le match est complet (tous les joueurs inscrits) et démarré. Un match
        annulé ou clôturé ne peut plus être ni validé ni contesté, et un litige en cours bloque le paiement jusqu'à sa
        résolution.
      </p>
      <p>Un match annulé avant son démarrage rembourse intégralement les pass bloqués.</p>
      <p>Toute triche, collusion entre joueurs ou faux résultat entraîne l'exclusion et l'annulation des récompenses.</p>
    </LegalSection>

    <LegalSection n="4bis" title="Tournois">
      <p>
        En tournoi, la commission d'arbitrage est de <strong className="text-white">5 %</strong> pour une finale à 8
        places ou moins, et de <strong className="text-white">10 %</strong> au-delà (deux arbitres). Le reste est
        réparti entre le podium selon les places affichées au moment de l'inscription.
      </p>
      <p>Chaque joueur d'une équipe (capitaine comme coéquipier) verrouille son propre pass à l'inscription ;
        il est remboursé si le tournoi n'est pas lancé. Les récompenses sont divisées en parts égales et versées
        directement à chaque membre. Tous les joueurs doivent être réellement inscrits sur ZOYD.</p>
    </LegalSection>

    <LegalSection n="5" title="Retraits" >
      <p>
        Retrait <strong className="text-white">minimum : 150 ZC (1 500 FCFA)</strong> —{' '}
        <strong className="text-white">commission ZOYD : 2 %</strong> affichés avant validation. Maximum :{' '}
        <strong className="text-white">1 000 000 FCFA par retrait</strong>, dans la limite d'un{' '}
        <strong className="text-white">plafond quotidien de 50 000 ZC (500 000 FCFA) sur 24 heures glissantes</strong> :
        le cumul de tous tes retraits des dernières 24 h ne peut pas dépasser ce plafond, même si chaque retrait
        reste sous le maximum. Le retrait part vers le numéro
        Mobile Money du pays de ton profil, via FedaPay.
      </p>
      <p>
        <strong className="text-white">Deux frais distincts, à ne pas confondre.</strong> La commission de 2 %
        est prélevée par ZOYD et constitue notre revenu : elle est déjà déduite du montant net affiché avant
        validation. À ce net s'ajoute le <strong className="text-white">propre taux de FedaPay</strong>, prélevé
        par FedaPay sur le transfert Mobile Money. Ce second taux est indépendant de ZOYD, ne nous revient pas,
        et n'est pas fixé par ZOYD : le montant effectivement crédité sur ton numéro peut donc être inférieur
        au net affiché. Le détail du taux appliqué t'est communiqué par ton opérateur Mobile Money.
      </p>
      <p>
        Délai habituel : de quelques minutes à 24 heures ouvrées. Si l'opérateur échoue le transfert, le montant est{' '}
        <strong className="text-white">automatiquement recrédité</strong> sur ton solde. Seul le solde cash est
        retirable.
      </p>
    </LegalSection>

    <LegalSection n="6" title="Litiges">
      <p>
        En cas de désaccord sur un résultat, ouvre une contestation depuis le match avec tes preuves (captures du
        tableau des scores) dans un délai de <strong className="text-white">30 minutes</strong> après la fin du match. Un arbitre ZOYD
        tranche ; sa décision est finale.
      </p>
    </LegalSection>

    <LegalSection n="7" title="Fraude et sanctions">
      <p>
        Multi-comptes, faux résultats, collusion, usurpation d'identité, exploitation de bugs : suspension temporaire
        ou définitive, annulation des récompenses liées à la fraude, signalement aux opérateurs de paiement si nécessaire.
      </p>
    </LegalSection>

    <LegalSection n="8" title="Droit applicable">
      <p>
        Les présentes conditions relèvent du <strong className="text-white">droit béninois</strong>. En cas de litige
        persistant après réclamation auprès de l'assistance, les tribunaux de Cotonou sont compétents.
      </p>
    </LegalSection>
  </LegalLayout>
);

export default ConditionsPage;
