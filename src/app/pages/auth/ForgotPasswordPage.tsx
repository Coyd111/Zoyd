/**
 * ForgotPasswordPage - reinitialisation du mot de passe.
 *
 * Deux etapes : demander un code de reinitialisation (par email ou SMS),
 * puis saisir ce code avec le nouveau mot de passe.
 *
 * INVARIANT : la reponse du serveur ne doit pas reveler si un compte
 * existe. Afficher un message identique dans les deux cas.
 * PIEGE : le code de reinitialisation n'est pas le mot de passe : le
 * nouveau mot de passe doit respecter les memes regles que a
 * l'inscription.
 * PIEGE : le delai d'attente avant de redemander un code doit etre
 * respecte, comme sur la page d'activation.
 */
import React, { useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from '../../lib/toast';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { ArrowLeft, KeyRound, ShieldCheck } from 'lucide-react';
import { requestPasswordReset, resetPasswordWithCode } from '../../lib/authApi';
import { SEOHead } from '../../components/SEOHead';
import Illustration from '../../components/ui/Illustration';
import { SkipLink } from '../../components/layout/SkipLink';

const ForgotPasswordPage: React.FC = () => {
  const navigate = useNavigate();
  const [identifier, setIdentifier] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isRequesting, setIsRequesting] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [devCode, setDevCode] = useState('');
  const [requestMessage, setRequestMessage] = useState('');

  const handleRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identifier.trim() || isRequesting) return;
    setIsRequesting(true);
    try {
      const response = await requestPasswordReset(identifier.trim());
      // P13 C14 (audit-3) : le serveur repond found: true TOUJOURS
      // (auth.mjs:326-332, anti-enumeration) et n'y divulgue jamais le
      // detail de l'envoi (pas de champ delivery sur cette route) : les
      // branches found === false et delivery === 'pending-provider' ne
      // pouvaient jamais s'ouvrir. La reponse identique est le choix
      // produit : le message affiche ne revele pas l'existence du compte.
      if (response.resetCode) setDevCode(response.resetCode);
      setRequestMessage(response.message);
      setCodeSent(true);
      toast.success(response.message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Demande impossible.');
    } finally {
      setIsRequesting(false);
    }
  };

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      toast.error('Les mots de passe ne correspondent pas.');
      return;
    }
    if (isResetting) return;
    setIsResetting(true);
    try {
      const response = await resetPasswordWithCode(identifier.trim(), code, newPassword);
      toast.success(response.message);
      navigate('/auth/login');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Réinitialisation impossible.');
    } finally {
      setIsResetting(false);
    }
  };

  return (
    <>
      <SkipLink />
      <main id="contenu-principal" tabIndex={-1} className="min-h-dvh bg-zoyd-black flex flex-col items-center justify-center p-5 relative font-ui scanline safe-top safe-bottom">
      <SEOHead
        title="Mot de passe oublié — ZOYD"
        description="Réinitialise ton mot de passe ZOYD avec un code de vérification."
        path="/auth/forgot"
        noindex
      />
      <Illustration
        nom="arme-bleue"
        className="absolute inset-0 w-full h-full object-cover opacity-10 mix-blend-luminosity grayscale pointer-events-none"
      />
      <div className="fixed inset-0 tactical-grid opacity-10 pointer-events-none" />

      <div className="w-full max-w-md relative z-10">
        <Button variant="ghost" onClick={() => navigate('/auth/login')} className="mb-6 text-white/70 hover:text-white">
          <ArrowLeft className="w-4 h-4 mr-2" />
          Retour connexion
        </Button>

        <div className="bg-zoyd-surface border border-white/10 p-5 sm:p-8">
          <div className="flex items-center justify-center mb-6">
            <div className="w-16 h-16 bg-zoyd-yellow/10 flex items-center justify-center">
              {codeSent ? <ShieldCheck className="w-8 h-8 text-zoyd-yellow" /> : <KeyRound className="w-8 h-8 text-zoyd-yellow" />}
            </div>
          </div>

          <h1 className="text-2xl sm:text-3xl font-display font-black text-white text-center mb-2 uppercase italic">
            Mot de passe oublié
          </h1>
          <p className="text-white/60 text-center text-sm mb-8">
            {codeSent
              ? 'Entre le code reçu puis choisis un nouveau mot de passe.'
              : 'Indique ton pseudo, email ou numéro. Tu recevras un code de vérification.'}
          </p>

          {codeSent && requestMessage ? (
            <div role="status" className="mb-6 border border-emerald-400/20 bg-emerald-400/10 px-4 py-3 text-center">
              <p className="text-sm font-semibold text-emerald-200">{requestMessage}</p>
              <p className="mt-1 text-[11px] leading-relaxed text-emerald-100/70">
                Identifiant saisi : <span className="font-mono text-emerald-100">{identifier.trim()}</span>
              </p>
            </div>
          ) : null}

          {!codeSent ? (
            <form onSubmit={handleRequest} className="space-y-4">
              <div>
                <label htmlFor="forgot-identifier" className="text-[10px] font-mono text-white/70 uppercase mb-2 block">
                  Pseudo, email ou numéro
                </label>
                <Input
                  id="forgot-identifier"
                  type="text"
                  placeholder="Ton identifiant"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  className="bg-black border border-white/10 text-white"
                  autoComplete="username"
                  required
                />
              </div>
              <Button
                type="submit"
                disabled={isRequesting || !identifier.trim()}
                className="w-full bg-white text-black py-4 font-display font-black uppercase tracking-widest text-xs italic hover:bg-zoyd-yellow transition-colors disabled:opacity-50"
              >
                {isRequesting ? 'Envoi en cours...' : 'Recevoir le code'}
              </Button>
            </form>
          ) : (
            <form onSubmit={handleReset} className="space-y-4">
              <div>
                <label htmlFor="reset-code" className="text-[10px] font-mono text-white/70 uppercase mb-2 block">
                  Code de vérification (8 chiffres)
                </label>
                <Input
                  id="reset-code"
                  type="text"
                  placeholder="12345678"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  className="bg-black border border-white/10 text-white text-center text-2xl tracking-widest"
                  inputMode="numeric"
                  maxLength={8}
                  required
                />
              </div>
              <div>
                <label htmlFor="reset-password" className="text-[10px] font-mono text-white/70 uppercase mb-2 block">
                  Nouveau mot de passe
                </label>
                <Input
                  id="reset-password"
                  type="password"
                  placeholder="8+ caractères, majuscule, chiffre, special"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="bg-black border border-white/10 text-white"
                  autoComplete="new-password"
                  required
                />
              </div>
              <div>
                <label htmlFor="reset-confirm" className="text-[10px] font-mono text-white/70 uppercase mb-2 block">
                  Confirmer le mot de passe
                </label>
                <Input
                  id="reset-confirm"
                  type="password"
                  placeholder="Répète le mot de passe"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="bg-black border border-white/10 text-white"
                  autoComplete="new-password"
                  required
                />
              </div>
              <Button
                type="submit"
                disabled={isResetting || code.length !== 8 || !newPassword || newPassword !== confirmPassword}
                className="w-full bg-white text-black py-4 font-display font-black uppercase tracking-widest text-xs italic hover:bg-zoyd-yellow transition-colors disabled:opacity-50"
              >
                {isResetting ? 'Réinitialisation...' : 'Réinitialiser'}
              </Button>
              <Button
                variant="ghost"
                size="md"
                animate={false}
                type="button"
                onClick={() => { setCodeSent(false); setCode(''); setDevCode(''); setRequestMessage(''); }}
                className="w-full text-sm text-white/70 hover:text-white transition-colors touch-target py-2"
              >
                Utiliser un autre identifiant
              </Button>
            </form>
          )}

          {import.meta.env.DEV && devCode ? (
            <div className="mt-4 border border-zoyd-yellow/30 bg-zoyd-yellow/5 px-4 py-3 text-center" role="status">
              <p className="text-[10px] font-mono uppercase tracking-widest text-zoyd-yellow mb-1">Mode dev — code reçu</p>
              <p className="font-display font-black text-2xl tracking-[0.3em] text-white">{devCode}</p>
            </div>
          ) : null}
        </div>
      </div>
      </main>
    </>
  );
};

export default ForgotPasswordPage;
