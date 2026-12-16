/**
 * RegisterPage - inscription d'un nouveau joueur.
 *
 * Formulaire long (identite, contact, pays, gaming, mot de passe, 2FA de
 * depart), valide par zod, puis creation du compte via l'API.
 *
 * INVARIANT : les regles de mot de passe (longueur, majuscule, chiffre,
 * caractere special) doivent rester identiques a celles du serveur : une
 * regle divergente donne un echec incomprehensible a l'utilisateur.
 * PIEGE : l'inscription peut s'arreter sur une ACTIVATION par email. Ne pas
 * enchainer la connexion : le compte n'est pas encore actif.
 * PIEGE : le numero de telephone determine les operateurs Mobile Money
 * disponibles (payoutOperators). Ne pas proposer un operateur invalide.
 * PIEGE : la confirmation des conditions (18 ans, CGU) est une condition
 * d'inscription : elle doit etre explicitement cochee.
 */
import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod/mini';
import { Link, useNavigate } from 'react-router';
import { motion, AnimatePresence } from 'motion/react';
import { toast } from '../../lib/toast';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import {
  Check,
  Eye,
  EyeOff,
  Smartphone,
  Tablet,
  Monitor,
  Gamepad2,
  ChevronRight,
  ChevronLeft,
  ShieldCheck,
  X,
  Zap,
  Globe,
} from 'lucide-react';
import { useAuthStore } from '../../stores/authStore';
import { useNotificationStore } from '../../stores/notificationStore';
import {
  CODM_RANGS,
  CONTROLLER_OPTIONS,
  COUNTRY_OPTIONS,
  DEVICE_OPTIONS,
} from '../../../lib/competition';
import { registerWithBackend, type RegisterPayload, type AuthResponse } from '../../lib/authApi';
import { getApiUrl } from '../../lib/apiClient';
import { getPhoneCountryMismatch, isAnySupportedPhone } from '../../../lib/payoutOperators';
import ZoydLogo from '../../components/branding/ZoydLogo';
import { SEOHead } from '../../components/SEOHead';
import Illustration from '../../components/ui/Illustration';
import { SkipLink } from '../../components/layout/SkipLink';
import { urlIllustration } from '../../lib/illustrations';

// RHF n'admet qu'un seul type de champs pour tout le formulaire : les deux
// étapes partagent donc la même forme et chaque étape renforce uniquement les
// champs qu'elle affiche. Tous les champs sont optionnels car le formulaire est
// partiel (une étape à la fois) — un champ monté vaut '' par défaut, donc les
// règles s'appliquent bien à ce que l'utilisateur saisit réellement.
// `z.coerce.number()` est remplacé par un union + transform : il type l'entrée
// du resolver en `unknown`, ce qui le rend incompatible avec le resolver RHF.
const levelCODMSchema = z.pipe(
  z.union([z.number(), z.string()]),
  z.transform((value) => Number(value)),
);

const registerFormBaseSchema = z.object({
  pseudo: z.optional(z.string()),
  email: z.optional(z.string()),
  phone: z.optional(z.string()),
  password: z.optional(z.string()),
  confirmPassword: z.optional(z.string()),
  gameId: z.optional(z.string()),
  levelCODM: z.optional(levelCODMSchema),
  rankMJ: z.optional(z.string()),
  rankBR: z.optional(z.string()),
  country: z.optional(z.string()),
  streamerPseudo: z.optional(z.string()),
  controllerType: z.optional(z.enum(['touch', 'controller', 'emulator', 'pc', 'other'])),
  device: z.optional(z.enum(['phone', 'tablet', 'pc', 'other'])),
  streamerMode: z.optional(z.boolean()),
  acceptAdult: z.optional(z.boolean()),
  acceptTerms: z.optional(z.boolean()),
});

// P2-1 (audit UI) : la promesse etait en haut, la realite en bas — la jauge
// montait a « Elite » pour un mot de passe que le schema rejette (le zod
// ci-dessous exige le caractere special, la jauge ne le testait jamais :
// « Azerty1234567 » etait affiche Elite PUIS refuse au submit). La regle du
// formulaire vit desormais ICI : le plafond de la jauge et la checklist sous
// le champ lisent cette table — plus aucun critere divergent entre affichage
// et validation.
// C-3 (audit UI) : regle S-7 unifiee (LandingPage, ModeSelectionPage) — la
// video decoratif ne se charge plus EN DESSOUS de 768px. Decision prise AU
// CHARGEMENT DU MODULE (pas de remount au resize).
const SHOW_CARD_VIDEO = typeof window !== 'undefined'
  && window.matchMedia('(min-width: 768px)').matches;

const PASSWORD_RULES = [
  { label: '8 caractères minimum', test: (value: string) => value.length >= 8 },
  { label: 'Au moins une majuscule', test: (value: string) => /[A-Z]/.test(value) },
  { label: 'Au moins un chiffre', test: (value: string) => /[0-9]/.test(value) },
  { label: 'Un caractère spécial', test: (value: string) => /[^A-Za-z0-9]/.test(value) },
];

const step1Schema = z.extend(registerFormBaseSchema, {
  // P13 C16 (audit-3) : max 30, aligne sur la troncature serveur
  // (auth.mjs:439) et sur ParametresPage (maxLength=30) : les deux ecrans
  // divergeaient (20 ici, 30 a l'edition) pour un meme plafond reel.
  pseudo: z.optional(z.string().check(
    z.minLength(3, 'Minimum 3 caractères'),
    z.maxLength(30, 'Maximum 30 caractères'),
  )),
  email: z.optional(z.email('Email invalide')),
  // La regle telephone reste identique a celle du serveur : huit chiffres
  // apres l'indicatif pour un mobile beninois, pas seulement une longueur.
  phone: z.optional(z.string().check(
    z.minLength(1, 'Numéro requis'),
    z.refine((value) => isAnySupportedPhone(value), {
      message: 'Numéro invalide. Exemple : +229 61 00 00 01',
    }),
  )),
  password: z.optional(z.string().check(
    z.minLength(8, 'Minimum 8 caractères'),
    z.regex(/[A-Z]/, 'Doit contenir au moins une majuscule'),
    z.regex(/[0-9]/, 'Doit contenir au moins un chiffre'),
    z.regex(/[^A-Za-z0-9]/, 'Doit contenir au moins un caractère spécial'),
  )),
}).check(z.refine((data) => data.password === data.confirmPassword, {
  message: 'Les mots de passe ne correspondent pas',
  path: ['confirmPassword'],
}));

const step2Schema = z.extend(registerFormBaseSchema, {
  gameId: z.optional(z.string().check(z.minLength(1, 'UID CODM requis'))),
  levelCODM: z.optional(z.pipe(
    levelCODMSchema,
    z.number().check(z.gte(1, 'Niveau invalide')),
  )),
}).check(z.refine((data) => !getPhoneCountryMismatch(data.phone || '', data.country), {
  message: 'Le pays du compte et le pays du numero ne correspondent pas.',
  path: ['country'],
}));

// Les valeurs du formulaire ne sont pas le payload : chaque étape n'en renseigne
// qu'une partie, `levelCODM` arrive en `string` depuis l'input texte, et
// `confirmPassword` n'existe qu'à l'étape 1 (jamais envoyé au backend).
type RegisterFormValues = Partial<Omit<RegisterPayload, 'levelCODM'>> & {
  levelCODM?: string | number;
  confirmPassword?: string;
};

const deviceIcons: Record<string, React.ElementType> = {
  phone: Smartphone,
  tablet: Tablet,
  pc: Monitor,
  other: Gamepad2,
};

const controllerIcons: Record<string, React.ElementType> = {
  touch: Smartphone,
  controller: Gamepad2,
  emulator: Monitor,
  pc: Monitor,
  other: Globe,
};

const formatCount = (n: number): string =>
Number.isFinite(n) && n > 0 ? `${Math.floor(n).toLocaleString('fr-FR')}` : '0';

const RegisterPage: React.FC = () => {
const [currentStep, setCurrentStep] = useState(1);
const [showPassword, setShowPassword] = useState(false);
const [isLoading, setIsLoading] = useState(false);
const [acceptAdult, setAcceptAdult] = useState(false);

// Chiffres réels via /api/stats (avant : 12.4K / 847 / 2.8K codés en dur).
const [liveStats, setLiveStats] = useState<{ players: number; matchesPlayed: number; zcDistributed: number } | null>(null);

React.useEffect(() => {
let cancelled = false;
fetch(getApiUrl('/api/stats'))
.then((res) => (res.ok ? res.json() : Promise.reject(new Error('stats'))))
.then((body) => {
if (!cancelled && body?.stats) setLiveStats(body.stats);
})
.catch(() => undefined);
return () => {
cancelled = true;
};
}, []);
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [formData, setFormData] = useState<RegisterFormValues>({});
  const [selectedDevice, setSelectedDevice] = useState<string>('');
  const navigate = useNavigate();
  const { login } = useAuthStore();

  const {
    register,
    handleSubmit,
    formState: { errors },
    watch,
    setValue,
    getValues,
  } = useForm<RegisterFormValues>({
    resolver: currentStep === 1 ? zodResolver(step1Schema) : currentStep === 2 ? zodResolver(step2Schema) : undefined,
    defaultValues: {
      controllerType: 'touch',
      country: 'Benin',
      rankMJ: 'Rookie',
      rankBR: 'Rookie',
      streamerMode: false,
    },
  });

  const password = watch('password') ?? '';
  const selectedController = watch('controllerType', 'touch');
  const streamerModeEnabled = watch('streamerMode', false);

  const getPasswordStrength = (pwd: string) => {
    if (!pwd) return 0;
    let strength = 0;
    if (pwd.length >= 8) strength++;
    if (pwd.length >= 12) strength++;
    if (/[a-z]/.test(pwd) && /[A-Z]/.test(pwd)) strength++;
    if (/\d/.test(pwd)) strength++;
    // P2-1 (audit UI) : sans le caractere special, zod REJETTE le mot de passe
    // au submit — la jauge ne peut pas annoncer la reussite maximale. Plafonne
    // a 3/4 (« Fort ») tant que la regle n'est pas satisfaite ; la checklist
    // affichee sous le champ dit CE QUI manque.
    if (!/[^A-Za-z0-9]/.test(pwd)) strength = Math.min(strength, 3);
    return strength;
  };

  const passwordStrength = getPasswordStrength(password);
  const strengthLabels = ['', 'Faible', 'Moyen', 'Fort', 'Elite'];

  const onStep1Submit = (data: RegisterFormValues) => {
    setFormData((prev) => ({ ...prev, ...data }));
    setCurrentStep(2);
  };

  const onStep2Submit = (data: RegisterFormValues) => {
    const phoneCountryMismatch = getPhoneCountryMismatch(data.phone || getValues('phone') || '', data.country);
    if (phoneCountryMismatch) {
      toast.error(phoneCountryMismatch.message);
      return;
    }
    if (!selectedDevice) {
      const msg = "Choisis ton appareil principal pour personnaliser ton expérience ZOYD.";
      toast.error(msg);
      useNotificationStore.getState().addNotification({
        type: 'system',
        title: 'Appareil requis',
        message: msg,
        priority: 'normal',
        metadata: { showToast: false, dedupeKey: 'register-no-device' },
      });
      return;
    }

    if (!data.gameId?.trim()) {
      const msg = 'Renseigne ton UID CODM avant de continuer.';
      toast.error(msg);
      useNotificationStore.getState().addNotification({
        type: 'system',
        title: 'UID requis',
        message: msg,
        priority: 'normal',
        metadata: { showToast: false, dedupeKey: 'register-no-gameid' },
      });
      return;
    }

    const gameId = data.gameId.trim();
    setFormData((prev) => ({
      ...prev,
      ...data,
      gameId,
      device: selectedDevice as RegisterPayload['device'],
      controllerType: (data.controllerType || getValues('controllerType') || 'touch') as RegisterPayload['controllerType'],
    }));
    setCurrentStep(3);
  };

  const onFinalSubmit = async () => {
    if (!acceptAdult) {
      toast.error('Tu dois confirmer avoir 18 ans ou plus pour créer un compte.');
      return;
    }
    if (!acceptTerms) {
      toast.error("Tu dois accepter les Conditions d'utilisation pour continuer.");
      return;
    }
    // Les étapes 1 et 2 garantissent pseudo/email/phone/password/gameId, mais
    // l'état accumulé reste typé partiel : on le vérifie avant l'envoi plutôt
    // que de laisser partir un payload incomplet vers l'API.
    const { pseudo, email, phone, password, gameId } = formData;
    if (!pseudo || !email || !phone || !password || !gameId) {
      toast.error('Formulaire incomplet, reprends l\'inscription.');
      return;
    }
    setIsLoading(true);
    try {
      // Les dates legales (adultAt/termsAt) sont posees par le serveur au
      // moment de l'ecriture (audit-5 A-5) : la date client n'est pas probante.
      const auth = await registerWithBackend({
        pseudo,
        email,
        phone,
        password,
        gameId,
        controllerType: formData.controllerType || 'touch',
        device: formData.device || 'phone',
        levelCODM: Number(formData.levelCODM) || 1,
        rankMJ: formData.rankMJ || 'Rookie',
        rankBR: formData.rankBR || 'Rookie',
        country: formData.country || 'Benin',
        streamerMode: Boolean(formData.streamerMode),
        streamerPseudo: formData.streamerMode ? formData.streamerPseudo : '',
        acceptAdult,
        acceptTerms,
      });

      // V1 simplifiée : compte directement actif + session immédiate (pas d'étape code).
      const response = auth as AuthResponse & { expiresAt?: string };
      if (response.user) {
        login(response.user, response.expiresAt);
        toast.success(`Bienvenue sur ZOYD, ${pseudo} !`);
      } else {
        toast.success('Compte créé avec succès. Connecte-toi.');
      }

      // Store pending welcome notification for after login
      try {
        const pending = JSON.parse(localStorage.getItem('zoyd_pending_notifs') || '[]');
        pending.push({
          type: 'system',
          title: 'Bienvenue sur ZOYD !',
          message: `Ton compte ${pseudo} est prêt. Commence par explorer la plateforme.`,
          priority: 'high',
          actionUrl: '/',
        });
        localStorage.setItem('zoyd_pending_notifs', JSON.stringify(pending));
      } catch { /* ignore localStorage errors */ }

      navigate('/');
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Inscription impossible.';
      toast.error(msg);
      useNotificationStore.getState().addNotification({
        type: 'system',
        title: 'Échec d\'inscription',
        message: msg,
        priority: 'high',
        metadata: { showToast: false, dedupeKey: `register-error-${msg}` },
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-dvh bg-zoyd-black flex flex-col lg:flex-row font-ui scanline safe-top">
      <SEOHead
        title="Inscription — ZOYD"
        description="Crée ton compte ZOYD et commence à jouer ou arbitrer."
        path="/auth/register"
        noindex
      />
      <SkipLink />
      <div className="fixed inset-0 tactical-grid opacity-10 pointer-events-none" />

      <div className="hidden lg:flex lg:w-1/2 relative bg-zoyd-black overflow-hidden">
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 0.3 }} className="absolute inset-0">
          <Illustration
            nom="operatrice-studio"
            className="w-full h-full object-cover opacity-20 mix-blend-luminosity grayscale pointer-events-none"
          />
        </motion.div>

        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 0.12 }}
          transition={{ duration: 3, delay: 0.5 }}
          className="absolute inset-0"
        >
          <Illustration
            nom="escouade-action"
            className="w-full h-full object-cover opacity-10 mix-blend-overlay grayscale pointer-events-none"
          />
        </motion.div>

        <div className="absolute inset-0 bg-gradient-to-t from-zoyd-black via-zoyd-black/60 to-transparent" />

        <div className="absolute top-8 left-8 z-10">
          <div className="flex items-center gap-2 px-3 py-1.5 bg-black/40 backdrop-blur-sm border border-white/10">
            <Zap className="w-3 h-3 text-zoyd-yellow" />
            <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">Rejoins la zone</span>
          </div>
        </div>

        <div className="relative z-10 p-16 flex flex-col justify-end h-full">
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="space-y-6 max-w-lg">
            <div className="inline-flex items-center gap-2 px-3 py-1 bg-zoyd-yellow/10 border border-zoyd-yellow/20 text-zoyd-yellow text-[10px] font-mono font-black uppercase tracking-[0.2em] italic">
              <Zap className="w-3.5 h-3.5" />
              Profil joueur ZOYD
            </div>
            <p className="text-6xl font-display font-black text-white italic uppercase leading-[0.9] tracking-tighter">
              Entre sur <br />
              <span className="text-zoyd-blue underline decoration-zoyd-blue/30 underline-offset-8">la plateforme</span>.
            </p>
            <p className="text-white/70 text-lg font-light">
              Crée ton compte, configure ton profil CODM et prépare ton entrée dans l'univers ZOYD.
            </p>

            <div className="grid grid-cols-3 gap-4 pt-6 border-t border-white/5">
{/* Chiffres FABRIQUES en dur (« 12.4K matchs », « 847 tournois »,
                « 2.8K joueurs ») alors que la base en compte 1. La home lit
                la vraie API /api/stats : le visiteur voyait « 12.4K » ici et
                « 0+ » la. On affiche le reel. */}
              {[
                { label: 'Matchs', value: liveStats?.matchesPlayed },
                { label: 'ZC distribués', value: liveStats ? formatCount(liveStats.zcDistributed) : undefined },
                { label: 'Joueurs', value: liveStats ? liveStats.players.toLocaleString('fr-FR') : undefined },
              ].map((stat) => (
                <div key={stat.label} className="text-center">
                  <div className="text-lg md:text-xl font-display font-black text-white italic">
                    {stat.value ?? '—'}
                  </div>
                  <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest mt-1">{stat.label}</div>
                </div>
              ))}
            </div>
          </motion.div>
        </div>
      </div>

      <main id="contenu-principal" tabIndex={-1} className="w-full lg:w-1/2 flex items-center justify-center px-5 py-10 sm:p-8 relative safe-bottom">
        <Illustration
          nom="operateur-lame"
          className="absolute inset-0 w-full h-full object-cover opacity-5 mix-blend-luminosity grayscale pointer-events-none"
        />
        <div className="w-full max-w-[560px]">
          <header className="mb-10">
            <div className="flex items-center justify-between mb-8">
              <Link to="/" className="flex items-center gap-2 group">
                <ZoydLogo compact className="group-hover:opacity-90 transition-opacity" />
              </Link>
              <div className="flex gap-1.5" role="group" aria-label={`Étape ${currentStep} sur 3`}>
                {[1, 2, 3].map((step) => (
                  <div
                    key={step}
                    className={`h-1 w-8 rounded-full transition-all duration-500 ${
                      step <= currentStep ? (step === currentStep ? 'bg-zoyd-yellow w-12' : 'bg-zoyd-blue') : 'bg-white/5'
                    }`}
                    aria-hidden="true"
                  />
                ))}
              </div>
            </div>
            <h1 className="text-2xl sm:text-3xl font-display font-black text-white uppercase italic tracking-tighter">
              {currentStep === 1 ? 'Créer un compte' : currentStep === 2 ? 'Configuration joueur' : 'Finalisation'}
            </h1>
            <p className="text-white/70 font-mono text-[10px] uppercase tracking-widest mt-1">
              {currentStep === 1 ? 'Étape 01 / 03 — Identité' : currentStep === 2 ? 'Étape 02 / 03 — Profil' : 'Étape 03 / 03 — Confirmation'}
            </p>
          </header>

          <AnimatePresence mode="wait">
            {currentStep === 1 && (
              <motion.form
                key="step1"
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -20 }}
                onSubmit={handleSubmit(onStep1Submit)}
                className="space-y-4"
              >
                <Input
                  label="Pseudo CODM"
                  autoComplete="username"
                  {...register('pseudo')}
                  error={errors.pseudo?.message}
                  placeholder="ShadowX"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Input
                    label="Email"
                    type="email"
                    autoComplete="email"
                    inputMode="email"
                    {...register('email')}
                    error={errors.email?.message}
                    placeholder="soldat@zoyd.com"
                  />
                  <Input
                    label="Téléphone"
                    type="tel"
                    autoComplete="tel"
                    inputMode="tel"
                    {...register('phone')}
                    error={errors.phone?.message}
                    placeholder="+229 60 00 00 00"
                  />
                </div>
                <p className="text-[11px] text-white/60">
                  Ton numéro reçoit ton retrait Mobile Money (dépôt / retrait). Il détermine les opérateurs disponibles selon ton pays.
                </p>

                <div className="relative">
                  <Input
                    label="Mot de passe"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    {...register('password')}
                    error={errors.password?.message}
                    placeholder="........"
                  />
                  <Button
                variant="ghost"
                size="sm"
                animate={false}
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
                    className="absolute right-2 top-8 touch-target flex items-center justify-center text-white/70 hover:text-white transition-colors"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </Button>
                  {password && (
                    <div className="mt-2">
                      <div className="flex items-center justify-between">
                        <div className="flex gap-1 flex-1 max-w-[120px]">
                          {[1, 2, 3, 4].map((index) => (
                            <div key={index} className={`h-1 flex-1 rounded-full ${index <= passwordStrength ? 'bg-zoyd-blue' : 'bg-white/5'}`} />
                          ))}
                        </div>
                        <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">
                          {strengthLabels[passwordStrength]}
                        </span>
                      </div>
                      {/* P2-1 (audit UI) : une jauge colorée ne dit pas CE QUI
                          manque. La checklist reprend les 4 regles du schema
                          (zod, meme source que PASSWORD_RULES) : coche si la
                          regle est satisfaite, croix sinon. */}
                      <ul className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1" aria-label="Critères du mot de passe">
                        {PASSWORD_RULES.map((rule) => {
                          const ok = rule.test(password);
                          return (
                            <li
                              key={rule.label}
                              className={`flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-widest ${ok ? 'text-green-400' : 'text-white/50'}`}
                            >
                              {ok ? <Check className="w-3 h-3 shrink-0" /> : <X className="w-3 h-3 shrink-0" />}
                              {rule.label}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>

                <Input
                  label="Confirmation du mot de passe"
                  type="password"
                  autoComplete="new-password"
                  {...register('confirmPassword')}
                  error={errors.confirmPassword?.message}
                  placeholder="........"
                />

                <Button type="submit" variant="primary" fullWidth size="lg" className="py-6 mt-6">
                  CONTINUER <ChevronRight className="w-5 h-5 ml-2" />
                </Button>
              </motion.form>
            )}

            {currentStep === 2 && (
              <motion.form
                key="step2"
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -20 }}
                onSubmit={handleSubmit(onStep2Submit)}
                className="space-y-6"
              >
                <div>
                  <label className="text-[10px] font-mono font-black text-zoyd-blue tracking-widest uppercase mb-4 block underline">
                    01 / Type d'appareil
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {DEVICE_OPTIONS.map((device) => {
                      const Icon = deviceIcons[device.id];
                      return (
                        <Button
                variant="secondary"
                size="sm"
                animate={false}
                          key={device.id}
                          type="button"
                          onClick={() => setSelectedDevice(device.id)}
                          aria-label={`Appareil: ${device.label}`}
                          className={`p-4 min-h-[44px] border transition-all flex flex-col items-center gap-2 ${
                            selectedDevice === device.id
                              ? 'bg-white text-black border-white'
                              : 'bg-zoyd-surface/20 border-white/5 text-white/70 hover:border-white/20'
                          }`}
                        >
                          <Icon className="w-6 h-6" />
                          <span className="text-[10px] font-mono font-black uppercase">{device.label}</span>
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="text-[10px] font-mono font-black text-zoyd-blue tracking-widest uppercase mb-4 block underline">
                    02 / Type de contrôle
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {CONTROLLER_OPTIONS.map((option) => {
                      const Icon = controllerIcons[option.id];
                      return (
                        <Button
                variant="secondary"
                size="sm"
                animate={false}
                          key={option.id}
                          type="button"
                          onClick={() => setValue('controllerType', option.id)}
                          aria-label={`Contrôle: ${option.label}`}
                          className={`p-4 min-h-[44px] border text-left transition-all ${
                            selectedController === option.id
                              ? 'bg-white text-black border-white'
                              : 'bg-zoyd-surface/20 border-white/5 text-white/70 hover:border-white/20'
                          }`}
                        >
                          <div className="flex items-center gap-3">
                            <Icon className="w-5 h-5" />
                            <div>
                              <div className="text-[10px] font-mono font-black uppercase tracking-widest">{option.id}</div>
                              <div className="text-xs font-display font-black italic uppercase">{option.label}</div>
                            </div>
                          </div>
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Input
                    label="ID CODM (UID obligatoire)"
                    inputMode="numeric"
                    {...register('gameId', { required: 'UID CODM requis' })}
                    error={errors.gameId?.message}
                    placeholder="6742..."
                  />
                  <Input label="Niveau actuel du compte" type="number" inputMode="numeric" {...register('levelCODM')} placeholder="150" />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="rankMJ" className="text-[10px] font-mono font-black text-white/70 uppercase mb-2 block tracking-widest">Grade MJ</label>
                    <select id="rankMJ" {...register('rankMJ')} className="w-full bg-transparent border-0 border-b border-white/20 p-3 touch-target text-xs font-display font-black italic uppercase text-white focus:border-zoyd-blue">
                      {CODM_RANGS.map((rank) => (
                        <option key={rank} value={rank} className="bg-zoyd-black">
                          {rank}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="rankBR" className="text-[10px] font-mono font-black text-white/70 uppercase mb-2 block tracking-widest">Grade BR</label>
                    <select id="rankBR" {...register('rankBR')} className="w-full bg-transparent border-0 border-b border-white/20 p-3 touch-target text-xs font-display font-black italic uppercase text-white focus:border-zoyd-blue">
                      {CODM_RANGS.map((rank) => (
                        <option key={rank} value={rank} className="bg-zoyd-black">
                          {rank}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="country" className="text-[10px] font-mono font-black text-white/70 uppercase mb-2 block tracking-widest">Pays</label>
                    <select id="country" {...register('country')} className="w-full bg-transparent border-0 border-b border-white/20 p-3 touch-target text-xs font-display font-black italic uppercase text-white focus:border-zoyd-blue">
                      {COUNTRY_OPTIONS.map((country) => (
                        <option key={country} value={country} className="bg-zoyd-black">
                          {country}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center gap-3 border border-white/10 px-4 py-3 bg-transparent touch-target">
                    <input id="streamerMode" type="checkbox" {...register('streamerMode')} className="w-4 h-4 accent-zoyd-yellow" />
                    <label htmlFor="streamerMode" className="text-[10px] font-mono font-black uppercase tracking-widest text-white/60">
                      Activer le pseudo streamer
                    </label>
                  </div>
                </div>

                {streamerModeEnabled && (
                  <Input
                    label="Pseudo streamer"
                    {...register('streamerPseudo')}
                    placeholder="ShadowXTV"
                  />
                )}

                <p className="text-[10px] font-mono text-white/70 uppercase tracking-widest">
                  Ces informations servent à personnaliser ton expérience de jeu, sans être exposées publiquement.
                </p>

                <div className="flex gap-4">
                  <Button
                variant="secondary"
                size="md"
                animate={false}
                    type="button"
                    onClick={() => {
                      if (formData.email) setValue('email', formData.email);
                      if (formData.pseudo) setValue('pseudo', formData.pseudo);
                      if (formData.password) setValue('password', formData.password);
                      if (formData.phone) setValue('phone', formData.phone);
                      if (formData.confirmPassword) setValue('confirmPassword', formData.confirmPassword);
                      setCurrentStep(1);
                    }}
                    aria-label="Retour à l'étape précédente"
                    className="flex-1 min-h-[44px] border border-white/10 py-5 font-display font-black text-[10px] tracking-widest uppercase opacity-40 hover:opacity-100 flex items-center justify-center gap-2 transition-all"
                  >
                    <ChevronLeft className="w-4 h-4" /> RETOUR
                  </Button>
                  <Button type="submit" variant="primary" fullWidth size="lg" className="flex-[2]">
                    VERIFIER LA CONFIG <ChevronRight className="w-5 h-5 ml-2" />
                  </Button>
                </div>
                {!selectedDevice ? (
                  <p className="text-[11px] font-mono uppercase tracking-widest text-zoyd-yellow" role="status">
                    Choisis ton appareil principal ci-dessus pour continuer.
                  </p>
                ) : null}
              </motion.form>
            )}

            {currentStep === 3 && (
              <motion.div
                key="step3"
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                className="space-y-8 text-center relative"
              >
                <div className="absolute inset-0 -mx-8 -my-4 overflow-hidden pointer-events-none">
                  {/* C-3 (audit UI) : cette video l'etait SANS GARDE S-7 —
                      decouverte en re-preuve : l'etape 3 du wizard chargeait
                      hero-bg.mp4 MEME mobile (decor a 10 % d'opacite). Meme
                      const que ModeSelectionPage / LandingPage. */}
                  {SHOW_CARD_VIDEO && (
                    <video
                      autoPlay
                      loop
                      muted
                      playsInline
                      className="absolute inset-0 w-full h-full object-cover opacity-10 mix-blend-luminosity grayscale pointer-events-none"
                    >
                      <source src={urlIllustration('hero-inscription') || ''} type="video/mp4" />
                    </video>
                  )}
                </div>

                <div className="relative z-10">
                  <div className="relative inline-block">
                    <div className="w-24 h-24 border-2 border-green-500 flex items-center justify-center bg-green-500/10">
                      <ShieldCheck className="w-12 h-12 text-green-500" />
                    </div>
                    <motion.div
                      animate={{ scale: [1, 1.2, 1], opacity: [0, 0.5, 0] }}
                      transition={{ repeat: Infinity, duration: 2 }}
                      className="absolute inset-0 border-2 border-green-500"
                    />
                  </div>

                  <div className="mt-6">
                    <h2 className="text-xl sm:text-2xl md:text-3xl font-display font-black text-white uppercase italic tracking-tighter">Profil pret</h2>
                    <p className="text-white/70 font-mono text-[11px] uppercase tracking-widest mt-2">
                      Compte #{formData.pseudo || 'ZOYD'} prêt pour ZOYD
                    </p>
                  </div>
                </div>

                <div className="relative z-10 hud-panel p-6 bg-zoyd-surface/20 border-white/5 text-left space-y-4">
                  <div className="flex justify-between items-center border-b border-white/20 pb-2">
                    <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">Identité</span>
                    <span className="text-xs font-display font-black text-white italic uppercase">{formData.pseudo}</span>
                  </div>
                  <div className="flex justify-between items-center border-b border-white/20 pb-2">
                    <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">Appareil principal</span>
                    <span className="text-xs font-display font-black text-zoyd-blue italic uppercase">{formData.device}</span>
                  </div>
                  <div className="flex justify-between items-center border-b border-white/20 pb-2">
                    <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">Contrôle</span>
                    <span className="text-xs font-display font-black text-white italic uppercase">{formData.controllerType || 'touch'}</span>
                  </div>
                  <div className="flex justify-between items-center border-b border-white/20 pb-2">
                    <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">Pays</span>
                    <span className="text-xs font-display font-black text-white italic uppercase">{formData.country || 'Benin'}</span>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">Mode streamer</span>
                    <span className="text-xs font-display font-black text-zoyd-yellow italic uppercase">
                      {formData.streamerMode ? 'Active' : 'Désactivé'}
                    </span>
                  </div>
                </div>

                <div className="relative z-10 flex gap-4">
                  <Button
                variant="secondary"
                size="md"
                animate={false}
                    type="button"
                    onClick={() => {
                      if (formData.gameId) setValue('gameId', formData.gameId);
                      if (formData.levelCODM) setValue('levelCODM', formData.levelCODM);
                      if (formData.rankMJ) setValue('rankMJ', formData.rankMJ);
                      if (formData.rankBR) setValue('rankBR', formData.rankBR);
                      if (formData.country) setValue('country', formData.country);
                      if (formData.streamerPseudo) setValue('streamerPseudo', formData.streamerPseudo);
                      if (formData.controllerType) setValue('controllerType', formData.controllerType);
                      if (formData.streamerMode !== undefined) setValue('streamerMode', formData.streamerMode);
                      setCurrentStep(2);
                    }}
                    aria-label="Retour aux réglages"
                    className="flex-1 min-h-[44px] border border-white/10 py-5 font-display font-black text-[10px] tracking-widest uppercase opacity-40 hover:opacity-100 flex items-center justify-center gap-2 transition-all"
                  >
                    RÉGLAGES
                  </Button>
                </div>

                <div className="relative z-10 space-y-3 text-left border border-white/10 bg-black/40 p-4">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      id="acceptAdult"
                      type="checkbox"
                      checked={acceptAdult}
                      onChange={(e) => setAcceptAdult(e.target.checked)}
                      className="w-4 h-4 mt-0.5 accent-zoyd-yellow"
                    />
                    <span className="text-[11px] font-mono uppercase tracking-widest text-white/70">
                      Je confirme avoir <span className="text-white font-black">18 ans ou plus</span>
                    </span>
                  </label>
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      id="acceptTerms"
                      type="checkbox"
                      checked={acceptTerms}
                      onChange={(e) => setAcceptTerms(e.target.checked)}
                      className="w-4 h-4 mt-0.5 accent-zoyd-yellow"
                    />
                    <span className="text-[11px] font-mono uppercase tracking-widest text-white/70">
                      J'accepte les{' '}
                      <Link to="/conditions" target="_blank" className="text-zoyd-yellow hover:text-white underline">
                        Conditions d'utilisation
                      </Link>
                      {' '}et les règles du{' '}
                      <Link to="/jeu-responsable" target="_blank" className="text-zoyd-yellow hover:text-white underline">
                        jeu responsable
                      </Link>
                    </span>
                  </label>
                </div>

                <div className="relative z-10">
                  <Button
                    type="button"
                    onClick={onFinalSubmit}
                    variant="primary"
                    fullWidth
                    size="lg"
                    className="py-6"
                    disabled={isLoading || !acceptAdult || !acceptTerms}
                  >
                    {isLoading ? <div className="w-6 h-6 border-2 border-black/30 border-t-black rounded-full animate-spin" /> : 'CRÉER MON COMPTE'}
                  </Button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          <footer className="mt-12 text-center border-t border-white/5 pt-8">
            <p className="text-white/70 text-[11px] font-mono uppercase tracking-widest">
              Déjà membre ?{' '}
              <Link to="/auth/login" className="text-zoyd-yellow hover:text-white transition-colors font-black italic ml-2 inline-flex items-center min-h-[44px]">
                ME CONNECTER
              </Link>
            </p>
          </footer>
        </div>
      </main>
    </div>
  );
};

export default RegisterPage;
