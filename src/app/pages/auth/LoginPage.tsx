/**
 * LoginPage - connexion d'un joueur (identifiant + mot de passe).
 *
 * Formulaire react-hook-form valide par zod, appel a loginWithBackend,
 * puis redirection vers l'espace du joueur.
 *
 * INVARIANT : la session est prouvee par le COOKIE httpOnly renvoye par le
 * serveur. Le token ne doit jamais etre stocke en JavaScript.
 * PIEGE : un mauvais mot de passe doit afficher le message du serveur, pas
 * ' session expiree ' : avant, le client ecraseait le code serveur et le
 * joueur lisait un message trompeur.
 * PIEGE : le bouton doit se desactiver pendant la soumission : deux
 * connexions simultanees creent deux sessions cote serveur.
 * PIEGE : la 2FA d'administration a sa propre page (Parametres) : la
 * connexion ne doit pas la melanger a l'authentification simple.
 */
import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod/mini';
import { Link, useLocation, useNavigate } from 'react-router';
import { motion } from 'motion/react';
import { toast } from '../../lib/toast';
import { Eye, EyeOff, ShieldCheck, ChevronRight, Lock } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { loginWithBackend } from '../../lib/authApi';
import { getApiUrl } from '../../lib/apiClient';
import { useAuthStore } from '../../stores/authStore';
import { useNotificationStore } from '../../stores/notificationStore';
import ZoydLogo from '../../components/branding/ZoydLogo';
import { SEOHead } from '../../components/SEOHead';
import Illustration from '../../components/ui/Illustration';
import { getPostLoginPath } from '../../lib/postLoginRedirect';

const loginSchema = z.object({
  emailOrPseudo: z.string().check(z.minLength(1, 'Email ou pseudo requis')),
  password: z.string().check(z.minLength(8, 'Le mot de passe doit contenir au moins 8 caractères')),
});

type LoginFormData = z.infer<typeof loginSchema>;

const LoginPage: React.FC = () => {
const [showPassword, setShowPassword] = useState(false);
const [isLoading, setIsLoading] = useState(false);

// Chiffres réels via /api/stats (avant : « 2,847 joueurs actifs » et les
// faux avatars S1/X2/ZK, codés en dur = fausse publicité, et en contradiction
// avec la home qui lit la même API).
const [livePlayerCount, setLivePlayerCount] = React.useState<string>('—');
const [liveTags, setLiveTags] = React.useState<string[]>(['ZOYD']);

React.useEffect(() => {
let cancelled = false;
fetch(getApiUrl('/api/stats'))
.then((res) => (res.ok ? res.json() : Promise.reject(new Error('stats'))))
.then((body) => {
if (cancelled) return;
const players = Number(body?.stats?.players);
if (Number.isFinite(players) && players >= 0) {
setLivePlayerCount(players.toLocaleString('fr-FR'));
// Avatars dérivés des initiales du nom de marque, plus de faux joueurs.
setLiveTags(['Z', 'O', 'Y']);
}
})
.catch(() => {
if (!cancelled) setLiveTags(['ZOYD']);
});
return () => {
cancelled = true;
};
}, []);
  const navigate = useNavigate();
  const location = useLocation();
  const { login } = useAuthStore();

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<LoginFormData>({
    resolver: zodResolver(loginSchema),
  });

  const onSubmit = async (data: LoginFormData) => {
    setIsLoading(true);
    try {
      const auth = await loginWithBackend(data.emailOrPseudo, data.password);
      
      login(auth.user, auth.expiresAt);

      useNotificationStore.getState().addNotification({
        type: 'system',
        title: 'Connexion réussie',
        message: `Content de te revoir, ${auth.user.pseudo} !`,
        priority: 'normal',
        actionUrl: '/',
        metadata: { showToast: true, dedupeKey: 'login-welcome' },
      });

      // Pickup pending registration notifications
      try {
        const pending = JSON.parse(localStorage.getItem('zoyd_pending_notifs') || '[]');
        if (Array.isArray(pending) && pending.length > 0) {
          for (const n of pending) {
            useNotificationStore.getState().addNotification({
              ...n,
              metadata: { showToast: true, dedupeKey: `pending-${n.title}` },
            });
          }
          localStorage.removeItem('zoyd_pending_notifs');
        }
      } catch { /* ignore */ }

      // ZD-06 : retour a la page demandee avant la redirection vers le login.
      // getPostLoginPath filtre les destinations externes (redirection ouverte).
      const from = (location.state as { from?: unknown } | null)?.from;
      navigate(getPostLoginPath(from), { replace: true });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Connexion impossible.';
      toast.error(errorMessage);
      useNotificationStore.getState().addNotification({
        type: 'system',
        title: 'Échec de connexion',
        message: errorMessage,
        priority: 'high',
        metadata: { showToast: false, dedupeKey: `login-error-${errorMessage}` },
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-dvh bg-zoyd-black flex flex-col lg:flex-row font-ui scanline safe-top">
      <SEOHead
        title="Connexion — ZOYD"
        description="Connecte-toi à ZOYD, la plateforme compétitive CODM en Afrique."
        path="/auth/login"
        noindex
      />
      <div className="fixed inset-0 tactical-grid opacity-10 pointer-events-none" />

      <div className="hidden lg:flex lg:w-1/2 relative bg-zoyd-black overflow-hidden">
        <motion.div
          initial={{ opacity: 0, scale: 1.1 }}
          animate={{ opacity: 0.3, scale: 1 }}
          transition={{ duration: 2, ease: 'easeOut' }}
          className="absolute inset-0"
        >
          <Illustration
            nom="duel-operateurs"
            className="w-full h-full object-cover opacity-20 mix-blend-luminosity grayscale pointer-events-none"
          />
        </motion.div>

        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 0.15 }}
          transition={{ duration: 3, delay: 1 }}
          className="absolute inset-0"
        >
          <Illustration
            nom="affiche-promo-cod"
            className="w-full h-full object-cover opacity-10 mix-blend-overlay grayscale pointer-events-none"
          />
        </motion.div>

        <div className="absolute inset-0 bg-gradient-to-t from-zoyd-black via-zoyd-black/60 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-r from-zoyd-black/40 to-transparent" />

        <div className="absolute top-8 right-8 z-10">
          <div className="flex items-center gap-2 px-3 py-1.5 bg-black/40 backdrop-blur-sm border border-white/10">
            <div className="w-2 h-2 bg-green-500 rounded-full animate-pulse" />
            <span className="text-[10px] font-mono text-white/70 uppercase tracking-widest">En ligne</span>
          </div>
        </div>

        <div className="relative z-10 p-16 flex flex-col justify-end h-full">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.5 }}
            className="space-y-6 max-w-lg"
          >
            <div className="inline-flex items-center gap-2 px-3 py-1 bg-zoyd-blue/10 border border-zoyd-blue/20 text-zoyd-blue text-[10px] font-mono font-black uppercase tracking-[0.2em] italic">
              <ShieldCheck className="w-3.5 h-3.5" />
              Accès sécurisé ZOYD
            </div>

            {/* ZD-11 : ce texte est decoratif. En H2, il ouvrait la page
                AVANT le H1 « Identification » (ordre des titres inverse). */}
            <p className="text-6xl font-display font-black text-white italic uppercase leading-[0.9] tracking-tighter">
              Le champ de <br />
              <span className="text-zoyd-yellow underline decoration-zoyd-yellow/30 underline-offset-8">bataille</span> attend.
            </p>

            <p className="text-white/70 text-lg font-light leading-relaxed">
              Retrouve ton profil joueur, ton portefeuille et tes modes de jeu dans le même espace.
            </p>

            <div className="grid grid-cols-2 gap-8 pt-8 border-t border-white/5">
              <div>
                <div className="text-2xl font-display font-black text-white italic">Profil unique</div>
                <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest mt-1">Compte centralisé</div>
              </div>
              <div>
                <div className="text-2xl font-display font-black text-white italic">Wallet intégré</div>
                <div className="text-[10px] font-mono text-white/70 uppercase tracking-widest mt-1">Gains et activité</div>
              </div>
            </div>

            {/* Chiffres et avatars FAIBRICIES (« 2,847 joueurs actifs », tags
                S1/X2/ZK presents comme de faux temoins sociaux) : c'est de
                la fausse publicite, et ca contredit la home qui lit la vraie
                API /api/stats. On affiche les donnees reelles. */}
            <div className="flex items-center gap-4 pt-4">
              <div className="flex -space-x-2">
                {liveTags.map((tag) => (
                  <div key={tag} className="w-8 h-8 border-2 border-zoyd-black bg-zoyd-surface flex items-center justify-center">
                    <span className="text-[10px] font-display font-black text-white/60 italic">{tag}</span>
                  </div>
                ))}
              </div>
              <div className="text-[10px] font-mono text-white/70">
                <span className="text-white/70 font-black">{livePlayerCount}</span> joueurs inscrits
              </div>
            </div>
          </motion.div>
        </div>
      </div>

      <div className="w-full lg:w-1/2 flex items-center justify-center px-5 py-10 sm:p-8 relative safe-bottom">
        <Illustration
          nom="portrait-ghost"
          className="absolute inset-0 w-full h-full object-cover opacity-5 mix-blend-luminosity grayscale pointer-events-none"
        />
        <motion.div
          initial={{ opacity: 0, x: 20 }}
          animate={{ opacity: 1, x: 0 }}
          className="w-full max-w-[440px]"
        >
          <div className="lg:hidden mb-12 flex justify-center">
            <Link to="/" className="inline-block group">
              <ZoydLogo className="group-hover:opacity-90 transition-opacity" />
            </Link>
          </div>

          <header className="mb-10">
            <h1 className="text-2xl sm:text-3xl md:text-4xl font-display font-black text-white uppercase italic tracking-tighter mb-2">
              Identification
            </h1>
            <p className="text-white/70 font-mono text-[11px] uppercase tracking-widest flex items-center gap-2">
              <Lock className="w-3 h-3" /> Accès joueur sécurisé
            </p>
          </header>

          <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
            <div className="space-y-4">
              <Input
                label="Email, téléphone ou pseudo"
                autoComplete="username"
                inputMode="text"
                {...register('emailOrPseudo', { required: 'Identification requise' })}
                error={errors.emailOrPseudo?.message}
                placeholder="ShadowX, +2296…, email"
              />

              <div className="relative">
                <Input
                  label="Mot de passe"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  {...register('password', { required: 'Mot de passe requis' })}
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
              </div>
            </div>

            <div className="flex justify-end">
              <Link
                to="/auth/forgot"
                className="inline-flex items-center min-h-[44px] text-xs text-white/60 hover:text-zoyd-yellow transition-colors touch-target py-2"
              >
                Mot de passe oublié ?
              </Link>
            </div>

            <Button
              type="submit"
              variant="primary"
              fullWidth
              size="lg"
              className="py-6 font-display font-black italic tracking-widest text-base md:text-lg group overflow-hidden relative"
              disabled={isLoading}
            >
              {isLoading ? (
                <div className="w-6 h-6 border-2 border-black/30 border-t-black rounded-full animate-spin" />
              ) : (
                <>
                  SE CONNECTER <ChevronRight className="w-6 h-6 ml-2 group-hover:translate-x-1 transition-transform" />
                </>
              )}
            </Button>

            <div className="relative py-4">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-white/5" />
              </div>
              <div className="relative flex justify-center">
                <span className="px-4 bg-zoyd-black text-[10px] font-mono text-white/70 uppercase tracking-widest">
                  Autres options
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3">
              <div className="border border-white/5 px-4 py-3 text-center">
                <span className="font-mono text-[10px] uppercase tracking-widest text-white/50">
                  Connexion par Google ou numéro de téléphone : bientôt disponible — email + mot de passe pour l&apos;instant
                </span>
              </div>
            </div>
          </form>

          <footer className="mt-12 text-center border-t border-white/5 pt-8">
            <p className="text-white/70 text-[11px] font-mono uppercase tracking-widest">
              Pas encore de compte ?{' '}
              <Link to="/auth/register" className="text-zoyd-yellow hover:text-white transition-colors font-black italic ml-2 inline-flex items-center min-h-[44px]">
                CRÉER MON COMPTE
              </Link>
            </p>
          </footer>
        </motion.div>
      </div>
    </div>
  );
};

export default LoginPage;
