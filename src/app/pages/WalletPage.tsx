/**
 * WalletPage - portefeuille : soldes, depots, retraits, historique.
 *
 * Affiche les soldes (cash, bonus, bloque, gains en attente), permet le
 * depot et le retrait Mobile Money, et liste les transactions.
 *
 * INVARIANT : le net d'un retrait vient du SERVEUR (netAmount, feeAmount).
 * Le recalculer ici affichait un montant different de celui reellement verse
 * par FedaPay.
 * INVARIANT : le taux de frais et le minimum de retrait sont publies par le
 * serveur. Ne pas les coder en dur dans l'ecran : le taux peut changer.
 * PIEGE : le retrait porte une cle d'idempotence, generee et conservee par
 * walletApi.ts. Un double-clic ou un retry ne doit produire qu'un seul
 * debit et un seul paiement FedaPay.
 * PIEGE : FedaPay preleve EN PLUS ses propres frais de transfert, qui ne
 * reviennent pas a ZOYD. Ne jamais annoncer un montant comme ' ce que tu
 * recevras ' sans cette precision (voir WithdrawalFeesNotice).
 * PIEGE : un 403 metier (2FA, transaction d'un autre compte) ne doit pas
 * etre traite comme une session expiree.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { toast } from '../lib/toast';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { Modal } from '../components/ui/Modal';
import { Input } from '../components/ui/Input';
import { useWalletStore } from '../stores/walletStore';
import { useAuthStore } from '../stores/authStore';
import { useSocketStore } from '../stores/socketStore';
import { Skeleton } from '../components/ui/Skeleton';
import BootstrapFailedPanel from '../components/BootstrapFailedPanel';
import { getFundingPromptCopy, parseFundingPrompt } from '../../lib/walletFunding';
import { getPayoutCountry, PAYOUT_COUNTRIES, isValidPhoneForCountry, phoneFormatError, formatPhoneInput, type PayoutOperator } from '../../lib/payoutOperators';
import { ZC_TO_FCFA, formatZC, formatFCFA, getRelativeTime } from '../../lib/utils';
import { getTransactionTypeLabel } from '../../lib/transactionLabels';
import { ArrowDownToLine, ArrowUpFromLine, Clock, CheckCircle2, XCircle, AlertCircle } from 'lucide-react';
import { WithdrawalFeesNotice, useWithdrawalFeesNoticeDismissed } from '../components/wallet/WithdrawalFeesNotice';
import { verifyFedaPayTransaction } from '../lib/walletApi';
import { SEOHead } from '../components/SEOHead';
import Illustration from '../components/ui/Illustration';

// Le minimum et le taux de frais viennent du serveur via le walletStore
// (`withdrawalMinAmount`, `withdrawalFeeRate`, publie par `/api/wallet/me`) :
// ils etaient codes en dur ici et dans le store, donc l'aperci pouvait
// diverger du montant reellement verse.

const FEDAPAY_SCRIPT_URL = 'https://cdn.fedapay.com/checkout.js';
let fedaPayLoadPromise: Promise<boolean> | null = null;

const loadFedaPayScript = (): Promise<boolean> => {
  if (typeof window !== 'undefined' && typeof window.FedaPay !== 'undefined') {
    return Promise.resolve(true);
  }
  if (!fedaPayLoadPromise) {
    fedaPayLoadPromise = new Promise<boolean>((resolve) => {
      const script = document.createElement('script');
      script.src = FEDAPAY_SCRIPT_URL;
      script.crossOrigin = 'anonymous';
      script.onload = () => resolve(true);
      script.onerror = () => { fedaPayLoadPromise = null; resolve(false); };
      document.head.appendChild(script);
    });
  }
  return fedaPayLoadPromise;
};

interface FedaPayCheckoutConfig {
  public_key: string;
  transaction: { amount: number; description: string; currency?: { iso: string } };
  customer?: { email?: string; firstname?: string; lastname?: string };
  onComplete?: (resp: { reason?: string; transaction?: { id: number | string } }) => void;
}

interface FedaPayWidget {
  open: () => void;
  close?: () => void;
}

interface FedaPayApi {
  init: (config: FedaPayCheckoutConfig) => FedaPayWidget;
  DIALOG_DISMISSED?: string;
  CHECKOUT_COMPLETED?: string;
}

declare global {
  interface Window {
    FedaPay?: FedaPayApi;
  }
}

const getFedaPay = (): FedaPayApi | null => {
  if (typeof window === 'undefined') return null;
  const fp = window.FedaPay;
  return fp && typeof fp.init === 'function' ? fp : null;
};

const WalletPage: React.FC = () => {
  const transactions = useWalletStore((s) => s.transactions);
  const withdraw = useWalletStore((s) => s.withdraw);
  const cashBalance = useWalletStore((s) => s.cashBalance);
  const bonusBalance = useWalletStore((s) => s.bonusBalance);
  const lockedBalance = useWalletStore((s) => s.lockedBalance);
  const pendingWinnings = useWalletStore((s) => s.pendingWinnings);
  const getAvailableToSpend = useWalletStore((s) => s.getAvailableToSpend);
const withdrawalFeeRate = useWalletStore((s) => s.withdrawalFeeRate);
const withdrawalMinAmount = useWalletStore((s) => s.withdrawalMinAmount);
const { dismissed: feesNoticeDismissed, dismissForever: dismissFeesNoticeForever, showAgain: showFeesNoticeAgain } = useWithdrawalFeesNoticeDismissed();
  const { user } = useAuthStore();
  const bootstrapReady = useSocketStore((s) => s.bootstrapReady);
  // F2 : distinguer "le bootstrap n'a pas encore abouti" (squelette, retries
  // en cours) de "le bootstrap a ACHEVE par un echec" (panne + Reessayer).
  // Avant le correctif, un echec definitive rendait ce squelette jusqu'au
  // bout : le joueur ne voyait jamais son solde, sans aucune explication.
  const bootstrapFailed = useSocketStore((s) => s.bootstrapFailed);
  const retryBootstrap = () => { void useSocketStore.getState().bootstrapServerState(user); };

  const [showDepositModal, setShowDepositModal] = useState(false);
  const [showWithdrawModal, setShowWithdrawModal] = useState(false);
  const [selectedOperator, setSelectedOperator] = useState('');
  const [withdrawOperator, setWithdrawOperator] = useState('');
  const [depositAmount, setDepositAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawPhone, setWithdrawPhone] = useState('');
  const [isWithdrawing, setIsWithdrawing] = useState(false);
  const [isDepositing, setIsDepositing] = useState(false);
  const [filter, setFilter] = useState<'all' | 'deposit' | 'withdraw' | 'prize_win'>('all');
  const [fundingPrefillKey, setFundingPrefillKey] = useState('');
  const [searchParams] = useSearchParams();

  // Pays payout depuis le profil (null = non supporté → retrait désactivé avec message).
  const payoutCountry = getPayoutCountry(user?.country);
  const operators = payoutCountry?.operators || [];
  // Dépôts via widget FedaPay (aucune contrainte pays) : fallback Bénin si pays non supporté.
  const depositOperators = operators.length > 0 ? operators : PAYOUT_COUNTRIES.bj.operators;

  // Presets alignés sur le retrait minimum (150 ZC) : aucun dépôt « coincé ».
  const presetAmounts = [150, 200, 500, 1000];
  const spendableBalance = getAvailableToSpend();
  const withdrawAmountNum = parseFloat(withdrawAmount) || 0;
  // Taux publie par le serveur (voir `withdrawalFeeRate` du walletStore) :
  // avant, `0.02` etait code en dur ici ET dans le store, et le net etait
  // recalcule des deux cotes. L'aperci avant envoi reste necessaire, il est
  // desormais aligne sur la valeur serveur.
  const withdrawFee = Math.round(withdrawAmountNum * withdrawalFeeRate * 100) / 100;
  const withdrawNet = Math.round((withdrawAmountNum - withdrawFee) * 100) / 100;

  // ── Pourquoi le retrait est-il bloqué ? ──────────────────────────────────
  // Le bouton de confirmation etait `disabled` sur sept conditions, sans jamais
  // conditions, sans jamais dire laquelle. Un bouton mort ne donne AUCUN
  // retour : le joueur cliquait et rien ne se passait, sans message. Le blocage
  // est donc calcule ici, affiché sous le formulaire, et le bouton reste
  // cliquable pour renvoyer la raison au clic.
  const withdrawAmountError = (() => {
    if (!withdrawAmount.trim()) return null;
    if (withdrawAmountNum <= 0) return 'Montant invalide.';
    if (withdrawAmountNum < withdrawalMinAmount) {
      return `Retrait minimum : ${withdrawalMinAmount} ZC (${formatFCFA(withdrawalMinAmount)}).`;
    }
    if (withdrawAmountNum > cashBalance) {
      return `Tu n'as que ${formatZC(cashBalance)} retirables.`;
    }
    return null;
  })();

  const withdrawPhoneError = (() => {
    if (!withdrawPhone.trim()) return null;
    if (!isValidPhoneForCountry(withdrawPhone, payoutCountry)) {
      return phoneFormatError(payoutCountry);
    }
    return null;
  })();

  // Ordre = ordre de résolution attendu du joueur.
  const withdrawBlocker = (() => {
    if (!payoutCountry) return 'Retraits indisponibles pour ton pays.';
    if (!withdrawOperator) return 'Choisis ton opérateur Mobile Money.';
    if (!withdrawAmount.trim()) return 'Indique le montant à retirer.';
    if (withdrawAmountError) return withdrawAmountError;
    if (!withdrawPhone.trim()) return 'Indique le numéro Mobile Money.';
    if (withdrawPhoneError) return withdrawPhoneError;
    return null;
  })();

  const depositAmountError = (() => {
    if (!depositAmount.trim()) return null;
    const value = parseFloat(depositAmount);
    if (Number.isNaN(value) || value <= 0) return 'Montant invalide.';
    return null;
  })();

  const depositBlocker = (() => {
    if (!depositAmount.trim()) return 'Choisis un montant à ajouter.';
    if (depositAmountError) return depositAmountError;
    if (!selectedOperator) return 'Choisis ton opérateur Mobile Money.';
    return null;
  })();

  /** Retire la mise en forme d'affichage : le serveur attend le numéro brut. */
  const stripPhoneFormatting = (value: string) => value.replace(/\s/g, '');
  const fundingPrompt = useMemo(() => parseFundingPrompt(searchParams), [searchParams]);
  const fundingCopy = fundingPrompt ? getFundingPromptCopy(fundingPrompt.context) : null;
  const canResumeFundingFlow =
    !!fundingPrompt?.returnTo && spendableBalance >= fundingPrompt.requiredAmount;
  const fundingKey = fundingPrompt
    ? `${fundingPrompt.context}:${fundingPrompt.requiredAmount}:${fundingPrompt.neededAmount}:${fundingPrompt.returnTo || ''}`
    : '';

  useEffect(() => {
    if (fundingPrompt) {
      setShowDepositModal(true);
    }
  }, [fundingPrompt]);

  useEffect(() => {
    if (fundingPrompt && fundingKey !== fundingPrefillKey) {
      setDepositAmount(fundingPrompt.neededAmount.toString());
      setFundingPrefillKey(fundingKey);
    }
  }, [fundingKey, fundingPrefillKey, fundingPrompt]);

  // Pré-remplit le numéro de retrait depuis le profil, UNE SEULE FOIS par
  // ouverture. Mis en forme pour rester lisible : le pavé numérique n'a pas de
  // touche espace, le joueur ne peut donc pas taper le format du placeholder.
  //
  // La garde précédente `!withdrawPhone` le rendait « remplir si vide », donc
  // VIDER le champ le remplissait à nouveau aussitôt : impossible de saisir un
  // numéro différent de celui du profil.
  const withdrawalPrefilled = useRef(false);
  useEffect(() => {
    if (!showWithdrawModal) {
      withdrawalPrefilled.current = false;
      return;
    }
    if (withdrawalPrefilled.current) return;
    withdrawalPrefilled.current = true;
    if (user?.phone) setWithdrawPhone(formatPhoneInput(user.phone, payoutCountry));
  }, [showWithdrawModal, user?.phone, payoutCountry]);

  const closeDepositModal = () => {
    setShowDepositModal(false);
    setDepositAmount('');
    setSelectedOperator('');
  };

  const closeWithdrawModal = () => {
    setShowWithdrawModal(false);
    setWithdrawAmount('');
    setWithdrawOperator('');
    setWithdrawPhone('');
  };

  const filteredTransactions = useMemo(() => {
    if (filter === 'all') return transactions;
    // GAINS regroupe tous les crédits : gains de match, commissions d'arbitrage, bonus.
    if (filter === 'prize_win') {
      return transactions.filter((transaction) =>
        transaction.type === 'prize_win' ||
        transaction.type === 'arbitration_fee' ||
        transaction.type === 'bonus'
      );
    }
    return transactions.filter((transaction) => transaction.type === filter);
  }, [filter, transactions]);

  const handleDeposit = async () => {
    // Un clic doit toujours produire un retour, comme pour le retrait.
    if (depositBlocker) {
      toast.error(depositBlocker);
      return;
    }
    const depositAmountNum = parseFloat(depositAmount);
    const amountFCFA = depositAmountNum * ZC_TO_FCFA; // miroir de payment-engine.mjs

    const publicKey = import.meta.env.VITE_FEDAPAY_PUBLIC_KEY;

    if (!publicKey) {
      toast.error("La clé FedaPay (VITE_FEDAPAY_PUBLIC_KEY) est manquante dans l'environnement local.");
      return;
    }

    // Check if FedaPay is loaded (via window — safe en module ESM)
    let fedapay = getFedaPay();
    if (!fedapay) {
      // Chargement du script : c'était invisible côté joueur. Le bouton
      // affiche désormais l'attente.
      setIsDepositing(true);
      const loaded = await loadFedaPayScript();
      setIsDepositing(false);
      fedapay = loaded ? getFedaPay() : null;
      if (!fedapay) {
        toast.error("Le service de paiement FedaPay n'est pas disponible. Recharge la page ou essaie plus tard.");
        return;
      }
    }

    // Using FedaPay Widget — API officielle : FedaPay.init(config) puis widget.open().
    // (Il n'existe pas de FedaPay.checkout() : l'ancien appel throw silencieusement.)
    // try/catch obligatoire : sans ça, une erreur synchrone devient un rejet non géré, totalement silencieux.
    // `settled` + vérification DOM : si init/open ne throw PAS mais n'affiche
    // rien (clé invalide, bloqueur), on l'annonce au lieu de rester muet.
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    try {
      const widget = fedapay.init({
        public_key: publicKey,
        transaction: {
          amount: amountFCFA,
          // Binding anti-vol : l'ID user est gravé dans la description.
          // Le serveur refuse de créditer si elle ne correspond pas au demandeur.
          description: `ZOYD:${user?.id || 'inconnu'} — Recharge ${depositAmountNum} ZC (~ ${amountFCFA} FCFA)`,
        },
        customer: {
          email: user?.email || 'joueur@zoyd.app',
          lastname: user?.pseudo || 'Joueur ZOYD'
        },
        onComplete: async (resp) => {
        markSettled();
        if (resp.reason === 'CHECKOUT COMPLETE') {
          if (!resp.transaction?.id) {
            toast.error('Transaction invalide.');
            return;
          }
          toast.loading('Vérification de la transaction...');
          try {
            const result = await verifyFedaPayTransaction(resp.transaction.id);
            toast.dismiss();
            if (result.ok) {
              toast.success(`${formatZC(result.amount || 0)} ajoutées dans ton portefeuille.`);
              // Update local state using hydrateFromServer
              useWalletStore.getState().hydrateFromServer(result.wallet);
            } else {
              toast.error('Erreur lors de la vérification.');
            }
          } catch (err) {
            toast.dismiss();
            toast.error(err instanceof Error ? err.message : 'Erreur lors de la vérification de la transaction FedaPay.');
          }
        } else {
          toast.error('Transaction annulée ou échouée.');
        }
        closeDepositModal();
      },
      });
      widget.open();
    } catch (err) {
      markSettled();
      toast.error(err instanceof Error ? err.message : "Le widget de paiement n'a pas pu s'ouvrir.");
    }
    window.setTimeout(() => {
      if (settled) return;
      const opened =
        typeof document !== 'undefined' &&
        document.querySelector('iframe[src*="fedapay" i], [id*="fedapay" i], [class*="fedapay" i]');
      if (!opened) {
        markSettled();
        toast.error("Le widget de paiement ne s'est pas ouvert. Désactive ton bloqueur de pub puis réessaie.");
      }
    }, 4000);
  };

  const handleWithdraw = async () => {
    if (!user) {
      toast.error('Session expirée. Reconnecte-toi.');
      return;
    }
    // Un clic doit TOUJOURS produire un retour. Le blocage est calculé au
    // préalable (`withdrawBlocker`) et renvoyé ici : plus de bouton mort.
    if (withdrawBlocker) {
      toast.error(withdrawBlocker);
      return;
    }
if (!payoutCountry) {
      toast.error(`Retraits bientôt disponibles pour ton pays (${user?.country || 'inconnu'}).`);
      return;
    }
    // Numéro brut : le serveur sait déjà retirer les séparateurs, mais le
    // feedback doit montrer exactement ce qui a été envoyé.
    const cleanPhone = stripPhoneFormatting(withdrawPhone.trim());
    setIsWithdrawing(true);
    try {
      const amount = parseFloat(withdrawAmount);
      if (isNaN(amount) || amount <= 0) {
        toast.error('Montant invalide.');
        return;
      }
      await withdraw(amount, withdrawOperator, cleanPhone, payoutCountry.iso);
      toast.success(`Retrait lancé vers ${cleanPhone} via ${withdrawOperator}.`);
      closeWithdrawModal();
    } catch (err) {
      // Ne jamais laisser le joueur sans retour : même une erreur inconnue
      // remonte avec son message.
      toast.error(err instanceof Error ? err.message : 'Erreur de retrait.');
    } finally {
      setIsWithdrawing(false);
    }
  };

  return (
    <div className="min-h-dvh bg-zoyd-black text-white font-ui scanline p-4 md:p-8 safe-top safe-bottom">
      <SEOHead title="Portefeuille — ZOYD" description="Gère tes dépôts, retraits et transactions ZC." path="/wallet" noindex />
      <div className="max-w-6xl mx-auto">
            <div className="relative mb-8 p-5 sm:p-6 md:p-8 border border-white/5 bg-zoyd-surface/20 overflow-hidden">
          <div className="absolute inset-0 z-0">
            <Illustration
              nom="operateur-lame"
              className="w-full h-full object-cover opacity-20 mix-blend-luminosity grayscale pointer-events-none"
            />
            <Illustration
              nom="duel-operateurs"
              className="absolute inset-0 w-full h-full object-cover opacity-10 mix-blend-overlay grayscale pointer-events-none"
            />
            <div className="absolute inset-0 bg-gradient-to-r from-zoyd-black via-zoyd-black/80 to-transparent" />
            <div className="absolute inset-0 tactical-grid opacity-10" />
          </div>
          <div className="relative z-10">
            <h1 className="text-2xl sm:text-3xl md:text-5xl font-display font-black text-white italic uppercase tracking-tighter mb-2">
              LE COFFRE-FORT <span className="text-zoyd-yellow">(WALLET)</span>
            </h1>
            <p className="text-white/60 max-w-xl">Recharge via Mobile Money, verrouille tes matchs et retire tes récompenses de manière sécurisée.</p>
          </div>
        </div>

        {!bootstrapReady && bootstrapFailed ? (
          <BootstrapFailedPanel onRetry={retryBootstrap} />
        ) : !bootstrapReady ? (
          <div className="space-y-6">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {[1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-28 bg-white/5" />
              ))}
            </div>
            <Skeleton className="h-96 bg-white/5" />
          </div>
        ) : fundingPrompt && fundingCopy ? (
          <div
            className={`mb-8 border p-5 ${
              canResumeFundingFlow
                ? 'border-green-400/20 bg-green-400/5'
                : 'border-zoyd-yellow/20 bg-zoyd-yellow/5'
            }`}
          >
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2">
                <div className="text-[10px] font-mono uppercase tracking-widest text-zoyd-yellow">
                  Financer ton inscription
                </div>
                <h2 className="text-xl font-display font-black italic text-white">{fundingCopy.title}</h2>
                <p className="text-sm text-white/60 max-w-2xl">{fundingCopy.body}</p>
              </div>
              <div className="grid sm:grid-cols-2 gap-3 min-w-full lg:min-w-[360px]">
                <FundingMetric label="Pass demande" value={formatZC(fundingPrompt.requiredAmount)} />
                <FundingMetric
                  label={canResumeFundingFlow ? 'Solde pret' : 'A ajouter maintenant'}
                  value={formatZC(canResumeFundingFlow ? 0 : fundingPrompt.neededAmount)}
                />
              </div>
            </div>

            <div className="mt-5 flex flex-wrap gap-3">
              {!canResumeFundingFlow ? (
                <Button variant="primary" onClick={() => setShowDepositModal(true)} aria-label="Ajouter les ZC nécessaires">
                  <ArrowDownToLine className="w-5 h-5" />
                  AJOUTER LES ZC
                </Button>
              ) : null}

              {canResumeFundingFlow && fundingPrompt.returnTo ? (
                <Link
                  to={fundingPrompt.returnTo}
                  aria-label={fundingCopy.returnLabel}
                  className="inline-flex items-center justify-center gap-2 bg-white text-black px-5 py-3 text-sm font-display font-black tracking-widest uppercase italic hover:bg-zoyd-yellow transition-colors"
                >
                  {fundingCopy.returnLabel}
                </Link>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="grid md:grid-cols-4 gap-6 mb-8">
          <BalanceCard label="Solde dispo" numeric={spendableBalance} hint={`~ ${formatFCFA(spendableBalance)}`} accent />
          <BalanceCard label="Cash retirable" numeric={cashBalance} hint={cashBalance >= withdrawalMinAmount ? "Pret au retrait" : `Minimum ${formatZC(withdrawalMinAmount)} pour retirer`} />
          <BalanceCard label="En jeu" numeric={lockedBalance} hint="Parties et tournois en cours" />
          <BalanceCard label="Bonus ZC" numeric={bonusBalance} hint="Utilisable, non retirable" />
        </div>

        <div className="grid md:grid-cols-2 gap-4 mb-8">
          <Button variant="primary" size="lg" fullWidth onClick={() => setShowDepositModal(true)} aria-label="Dépôt Mobile Money (ajouter des ZC)">
            <span className="inline-flex items-center gap-2">
              <ArrowDownToLine className="w-5 h-5 shrink-0" />
              DÉPÔT
            </span>{' '}
            MOBILE MONEY (AJOUTER DES ZC)
          </Button>
          <Button variant="secondary" size="lg" fullWidth onClick={() => setShowWithdrawModal(true)} aria-label="Retirer mes récompenses">
            <span className="inline-flex items-center gap-2">
              <ArrowUpFromLine className="w-5 h-5 shrink-0" />
              RETIRER
            </span>{' '}
            MES RÉCOMPENSES
          </Button>
        </div>

        <Card className="mb-8">
          <CardHeader>
            <CardTitle>En un coup d'oeil</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid md:grid-cols-3 gap-4 text-sm">
              <div className="border border-white/5 p-4 bg-black/40">
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/70 mb-2">Récompenses en attente</div>
                <div className="text-xl md:text-2xl font-display font-black text-white">{formatZC(pendingWinnings)}</div>
              </div>
              <div className="border border-white/5 p-4 bg-black/40">
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/70 mb-2">Frais de retrait</div>
                {/* P13 C10 (audit-3) : le taux est publie par le serveur (walletStore.withdrawalFeeRate) -
                    le "2%" en dur divergeait a la premiere edition de la politique. */}
                <div className="text-xl md:text-2xl font-display font-black text-zoyd-yellow">{Math.round(withdrawalFeeRate * 10000) / 100}%</div>
              </div>
              <div className="border border-white/5 p-4 bg-black/40">
                <div className="text-[10px] font-mono uppercase tracking-widest text-white/70 mb-2">Retrait minimum</div>
                <div className="text-xl md:text-2xl font-display font-black text-white">{formatZC(withdrawalMinAmount)}</div>
              </div>
            </div>
            <p className="mt-4 text-[11px] font-mono uppercase tracking-widest text-white/70">
              18+ — Ne joue jamais avec plus que ce que tu peux perdre.{' '}
              <Link to="/conditions" className="text-zoyd-yellow hover:text-white underline">
                Frais et conditions
              </Link>
              {' · '}
              <Link to="/jeu-responsable" className="text-zoyd-yellow hover:text-white underline">
                Jeu responsable
              </Link>
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <CardTitle>Historique de ton solde</CardTitle>
              <div className="flex flex-wrap gap-2">
                <WalletFilter active={filter === 'all'} onClick={() => setFilter('all')} label="TOUS" />
                <WalletFilter active={filter === 'deposit'} onClick={() => setFilter('deposit')} label="AJOUTS" />
                <WalletFilter active={filter === 'withdraw'} onClick={() => setFilter('withdraw')} label="RETRAITS" />
                <WalletFilter active={filter === 'prize_win'} onClick={() => setFilter('prize_win')} label="RÉCOMPENSES" />
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {filteredTransactions.length > 0 ? (
                filteredTransactions.map((transaction) => (
                  <TransactionRow key={transaction.id} {...transaction} />
                ))
              ) : (
                <div className="py-12 text-center relative overflow-hidden">
                  <div className="absolute inset-0 opacity-[0.04]">
                    <Illustration
                      nom="portrait-ghost"
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <Clock className="relative w-12 h-12 text-white/40 mx-auto mb-4" />
                  <p className="relative text-white/70 font-mono text-sm uppercase tracking-widest">Ton solde n'a pas encore bouge</p>
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        <Modal isOpen={showDepositModal} onClose={closeDepositModal} title="Ajouter des ZC" size="md">
          <div className="space-y-6">
            <div>
              <label htmlFor="deposit-amount" className="block text-sm font-medium text-white mb-3">Montant à ajouter</label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
                {presetAmounts.map((preset) => (
                    <Button
                variant="secondary"
                size="sm"
                animate={false}
                      key={preset}
                      onClick={() => setDepositAmount(preset.toString())}
                      aria-label={`Ajouter ${preset} ZC`}
                      aria-pressed={depositAmount === preset.toString()}
                      className={`px-3 py-3 min-h-[44px] whitespace-nowrap touch-target border font-display font-bold transition-all ${
                        depositAmount === preset.toString()
                          ? 'bg-white/10 border-zoyd-yellow text-white'
                          : 'bg-white/5 border-white/10 hover:border-zoyd-yellow text-zoyd-yellow'
                      }`}
                  >
                    {preset} ZC
                  </Button>
                ))}
              </div>
              <Input
                id="deposit-amount"
                type="number"
                inputMode="numeric"
                value={depositAmount}
                onChange={(event) => setDepositAmount(event.target.value)}
                placeholder="Montant personnalisé"
                error={depositAmountError || undefined}
                helperText={`1 ZC = ${ZC_TO_FCFA} FCFA. Le montant est débité par FedaPay sur ton opérateur.`}
              />
            </div>

            <div>
              <label htmlFor="operator-select" className="block text-sm font-medium text-white mb-3">Opérateur Mobile Money</label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {depositOperators.map((operator) => (
                    <Button
                variant="secondary"
                size="md"
                animate={false}
                      key={operator.id}
                      onClick={() => setSelectedOperator(operator.id)}
                      aria-label={`Payer avec ${operator.name}`}
                      aria-pressed={selectedOperator === operator.id}
                      className={`p-4 touch-target border transition-all ${
                      selectedOperator === operator.id
                        ? 'border-zoyd-yellow bg-white/10'
                        : 'border-white/10 hover:border-white/20'
                    }`}
                  >
                    <OperatorBadge operator={operator} />
                    <p className="text-xs font-display font-semibold text-white text-center">{operator.name}</p>
                  </Button>
                ))}
              </div>
            </div>

            {depositBlocker && (
              <p
                role="status"
                className="text-xs text-zoyd-yellow border border-zoyd-yellow/25 bg-zoyd-yellow/5 p-3"
              >
                {depositBlocker}
              </p>
            )}

            <Button variant="primary" fullWidth onClick={handleDeposit} disabled={isDepositing} aria-label="Ajouter ces ZC (confirmer le dépôt)">
              {isDepositing ? 'Ouverture du paiement…' : 'Ajouter ces ZC'}
            </Button>
          </div>
        </Modal>

        <Modal isOpen={showWithdrawModal} onClose={closeWithdrawModal} title="Retirer mes ZC" size="md">
          <div className="space-y-6">
            {/* Avertissement sur les deux frais (ZOYD + FedaPay). Masquable
                definitivement, car les 2 % sont souvent lus comme le seul cout
                alors que FedaPay preleve son propre taux en plus. */}
            {!feesNoticeDismissed && withdrawAmountNum >= withdrawalMinAmount && (
              <WithdrawalFeesNotice
                zoydFeeRate={withdrawalFeeRate}
                zoydFee={withdrawFee}
                netAfterZoyd={withdrawNet}
                onDismissForever={dismissFeesNoticeForever}
              />
            )}

            <div>
              <label htmlFor="withdraw-amount" className="block text-sm font-medium text-white mb-3">Montant à retirer</label>
              <Input
                id="withdraw-amount"
                type="number"
                inputMode="numeric"
                value={withdrawAmount}
                onChange={(event) => setWithdrawAmount(event.target.value)}
                placeholder={`${withdrawalMinAmount} ZC minimum (${formatFCFA(withdrawalMinAmount)})`}
                error={withdrawAmountError || undefined}
                max={cashBalance}
              />
              {/* Le seuil et le solde étaient deux `disabled` invisibles. On les
                  affiche en clair, avec un raccourci « tout retirer ». */}
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-white/60">
                  Retirable : <span className="text-white font-mono">{formatZC(cashBalance)}</span>
                  {' · '}minimum <span className="text-white font-mono">{formatZC(withdrawalMinAmount)}</span>
                </span>
                {cashBalance >= withdrawalMinAmount && (
                  <Button
                variant="ghost"
                size="link"
                animate={false}
                    type="button"
                    onClick={() => setWithdrawAmount(String(cashBalance))}
                    className="font-mono uppercase tracking-wider text-zoyd-yellow hover:text-white underline underline-offset-2 min-h-[44px] px-2"
                  >
                    Tout retirer
                  </Button>
                )}
              </div>
              {withdrawAmountNum >= withdrawalMinAmount && (
                <div className="mt-3 border border-white/10 bg-black/40 p-3 space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-white/60">Montant demandé</span>
                    <span className="text-white font-mono">{formatZC(withdrawAmountNum)}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-white/60">Commission ZOYD ({Math.round(withdrawalFeeRate * 10000) / 100}&nbsp;%)</span>
                    <span className="text-red-400 font-mono">-{formatZC(withdrawFee)}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-white/60">Frais de transfert FedaPay</span>
                    <span className="text-white/50 font-mono">appliqués par FedaPay</span>
                  </div>
                  <div className="border-t border-white/10 pt-1 flex justify-between text-xs">
                    <span className="text-white/80 font-semibold">Envoyé à FedaPay</span>
                    <span className="text-green-400 font-mono font-bold">{formatZC(withdrawNet)} (~ {formatFCFA(withdrawNet)})</span>
                  </div>
                  <p className="text-[10px] text-white/50 pt-1 leading-relaxed">
                    Le montant crédité sur ton numéro sera inférieur ou égal à ce net : FedaPay
                    prélève son propre taux sur le transfert, et ce taux ne revient pas à ZOYD.
                  </p>
                </div>
              )}
              <p className="text-xs text-white/60 mt-2">
                Le retrait débite ton solde retirable et la commission ZOYD de {Math.round(withdrawalFeeRate * 10000) / 100}&nbsp;%.
                Les frais de transfert FedaPay s&apos;appliquent en plus.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-white mb-3">
                Opérateur Mobile Money{payoutCountry ? ` (${payoutCountry.label})` : ''}
              </label>
              {!payoutCountry ? (
                <p className="text-xs text-zoyd-yellow border border-zoyd-yellow/20 bg-zoyd-yellow/5 p-3">
                  Retraits disponibles au Bénin, en Côte d'Ivoire, au Sénégal et au Togo pour le moment
                  (ton pays : {user?.country || 'inconnu'}). Les dépôts et le jeu restent ouverts.
                  Ne falsifie pas ton pays : le retrait part vers un numéro du pays réel du profil.
                </p>
              ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {operators.map((operator) => (
                  <Button
                variant="secondary"
                size="md"
                animate={false}
                    key={operator.id}
                    onClick={() => setWithdrawOperator(operator.id)}
                    aria-label={`Retirer via ${operator.name}`}
                    className={`p-4 touch-target border transition-all ${
                      withdrawOperator === operator.id
                        ? 'border-zoyd-yellow bg-white/10'
                        : 'border-white/10 hover:border-white/20'
                    }`}
                  >
                    <OperatorBadge operator={operator} />
                    <p className="text-xs font-display font-semibold text-white text-center">{operator.name}</p>
                  </Button>
                ))}
              </div>
              )}
            </div>

            <div>
              <label htmlFor="withdraw-phone" className="block text-sm font-medium text-white mb-3">Numéro de téléphone</label>
              <Input
                id="withdraw-phone"
                type="tel"
                inputMode="tel"
                value={withdrawPhone}
                // Le pavé numérique n'a pas de touche espace : on applique le
                // format tout seul, le joueur tape uniquement des chiffres.
                onChange={(event) => setWithdrawPhone(formatPhoneInput(event.target.value, payoutCountry))}
                placeholder={payoutCountry?.placeholder || '+229 01 61 00 00 01'}
                autoComplete="tel"
                error={withdrawPhoneError || undefined}
                helperText={!withdrawPhoneError
                  ? `Le numéro Mobile Money où recevoir les fonds${payoutCountry ? ` (${payoutCountry.label}, ${payoutCountry.prefix}…)` : ''}.`
                  : undefined}
              />
            </div>

            {/* Raison du blocage, toujours visible AVANT le clic. Le bouton
                reste actif : cliquer renverra le même message en toast, donc
                plus aucun clic sans retour. */}
            {withdrawBlocker && (
              <p
                role="status"
                className="text-xs text-zoyd-yellow border border-zoyd-yellow/25 bg-zoyd-yellow/5 p-3"
              >
                {withdrawBlocker}
              </p>
            )}

            <Button
              variant="primary"
              fullWidth
              onClick={handleWithdraw}
              disabled={isWithdrawing}
              aria-label="Confirmer le retrait"
            >
              {isWithdrawing ? 'Transfert en cours...' : 'Retirer mes récompenses'}
            </Button>

            {/* Masquer l'avertissement ne doit pas le rendre inaccessible :
                le joueur peut le reafficher s'il forget la commission ZOYD. */}
            {feesNoticeDismissed && (
              <Button
                variant="ghost"
                size="sm"
                animate={false}
                type="button"
                onClick={showFeesNoticeAgain}
                className="w-full text-center text-[10px] font-mono uppercase tracking-wider text-white/50 hover:text-amber-400 transition-colors underline underline-offset-2 touch-target"
              >
                Rappeler les frais de retrait (ZOYD + FedaPay)
              </Button>
            )}
          </div>
        </Modal>
      </div>
    </div>
  );
};

const OperatorBadge = React.memo(({ operator }: { operator: PayoutOperator }) => (
  <div
    aria-hidden="true"
    className="w-14 h-14 mx-auto mb-2 flex items-center justify-center overflow-hidden"
    style={{ backgroundColor: operator.bg }}
  >
    {operator.logo ? (
      <img
        src={operator.logo}
        alt=""
        loading="lazy"
        className="w-full h-full object-contain p-1.5"
      />
    ) : (
      <span
        className="font-display font-black italic leading-none px-1 text-center"
        style={{
          color: operator.fg,
          fontSize: operator.mark.length > 5 ? 11 : operator.mark.length > 3 ? 13 : 16,
        }}
      >
        {operator.mark}
      </span>
    )}
  </div>
));

const BalanceCard = React.memo(({ label, numeric, hint, accent = false }: { label: string; numeric: number; hint: string; accent?: boolean }) => (
  <Card className={accent ? 'bg-gradient-to-br from-zoyd-yellow/10 to-transparent border-zoyd-yellow' : ''}>
    <CardHeader>
      <CardTitle className="text-white/60 text-sm">{label}</CardTitle>
    </CardHeader>
    <CardContent>
      {/* Solde en texte statique : AnimatedNumber animait depuis 0 après hydratation,
          d'où "0 ZC / ~11 544 FCFA" transitoire vu en capture OpenCLI. */}
      <div className={`text-2xl sm:text-3xl md:text-4xl font-display font-black tabular-nums mb-2 ${accent ? 'text-zoyd-yellow' : 'text-white'}`}>{formatZC(numeric)}</div>
      <div className="text-sm text-white/60">{hint}</div>
    </CardContent>
  </Card>
));

const WalletFilter = React.memo(({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) => (
    <Button
                variant="secondary"
                size="sm"
                animate={false}
    onClick={onClick}
    aria-label={`Filtrer par ${label}`}
    className={`px-3 py-1.5 touch-target text-[10px] font-mono font-black uppercase tracking-widest border transition-all ${
      active ? 'bg-white text-black border-white' : 'bg-transparent text-white/70 border-white/10 hover:border-white/20'
    }`}
  >
    {label}
  </Button>
));

const FundingMetric = React.memo(({ label, value }: { label: string; value: string }) => (
  <div className="border border-white/10 bg-black/40 px-4 py-3">
    <div className="text-[10px] font-mono uppercase tracking-widest text-white/70 mb-1">{label}</div>
    <div className="font-display font-black text-lg text-white italic">{value}</div>
  </div>
));

interface TransactionRowProps {
  type: string;
  amount: number;
  description?: string;
  status: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

const TransactionRow = React.memo(({ type, amount, description, status, timestamp, metadata }: TransactionRowProps) => {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const isPositive = safeAmount >= 0;
  // P13 C16 (audit-3) : la table des libelles FR vit desormais dans
  // transactionLabels (partagee avec EarningsDashboard, qui affichait les
  // types bruts). Le fallback est le type brut : un type inconnu reste
  // visible, jamais masque.
  const typeLabel = getTransactionTypeLabel(type);

  const statusIcon =
    status === 'completed' ? (
      <CheckCircle2 className="w-4 h-4 text-green-400" />
    ) : status === 'failed' || status === 'cancelled' ? (
      <XCircle className="w-4 h-4 text-red-400" />
    ) : (
      <AlertCircle className="w-4 h-4 text-zoyd-yellow" />
    );

  const timeValue = timestamp ? new Date(timestamp).getTime() : NaN;
  // Le statut brut est un mot anglais technique affiché au joueur. On le
  // traduit, et surtout on distingue « ÉCHOUÉ » : un retrait refusé par FedaPay
  // qui s'affichait « completed » était indiscernable d'un retrait réussi.
  const statusLabel = status === 'completed'
    ? 'Réussi'
    : status === 'failed'
      ? 'Échoué'
      : status === 'cancelled'
        ? 'Annulé'
        : status === 'pending'
          ? 'En cours'
          : status === 'frozen'
            ? 'Bloqué'
            : status;
  const timeLabel = Number.isFinite(timeValue) ? getRelativeTime(timestamp) : '—';
  const feeValue = Number(metadata?.feeAmount ?? 0);
  const feeLabel = Number.isFinite(feeValue) && feeValue > 0 ? ` / frais ${feeValue.toFixed(1)} ZC` : '';

  return (
    <div className="flex items-center justify-between border border-white/5 p-4 bg-black/40 touch-target">
      <div className="flex items-center gap-4 min-w-0">
        {statusIcon}
        <div className="min-w-0">
          <div className="font-display font-black text-sm uppercase italic text-white truncate">{description || typeLabel}</div>
          <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest">
            {typeLabel} / {timeLabel}
            {feeLabel}
          </div>
        </div>
      </div>
      <div className="text-right shrink-0">
        <div className={`font-display font-black text-lg ${isPositive ? 'text-green-400' : 'text-red-400'}`}>
          {/* Le signe compte : un retrait affichait « 200 ZC » sans moins, donc
              visuellement identique à un dépôt de 200 ZC. L'historique
              présentait des sorties d'argent comme des entrées. */}
          {isPositive ? '+' : '−'}{formatZC(Math.abs(safeAmount))}
        </div>
        <Badge variant={status === 'completed' ? 'success' : status === 'pending' ? 'yellow' : 'disabled'}>
          {statusLabel ?? status}
        </Badge>
      </div>
    </div>
  );
});

export default WalletPage;
