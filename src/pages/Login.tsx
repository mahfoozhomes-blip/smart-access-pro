import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { BrandMark, Icon } from '../components/Icon';
import { Alert, Button, Field, Input, Modal, Spinner, useToast } from '../components/ui';
import { DEMO_PASSWORD } from '../data/demoSeed';
import { ROLE_SHORT } from '../lib/permissions';
import { useAuth, useData } from '../state/AppProvider';

export function Login() {
  const {
    user,
    demoMode,
    signIn,
    signInWithGoogle,
    signInAsDemo,
    signingIn,
    authError,
    resetPassword,
    ready,
  } = useAuth();
  const { users, loading } = useData();
  const navigate = useNavigate();
  const toast = useToast();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetEmail, setResetEmail] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetMessage, setResetMessage] = useState<string | null>(null);
  const [demoBusy, setDemoBusy] = useState<string | null>(null);
  const [googleBusy, setGoogleBusy] = useState(false);

  if (user) return <Navigate to="/" replace />;

  const demoAccounts = users.filter((u) => u.isDemo && u.status === 'active');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await signIn(email, password);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    }
  };

  const handleGoogle = async () => {
    setError(null);
    setGoogleBusy(true);
    try {
      await signInWithGoogle();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleDemo = async (uid: string) => {
    setError(null);
    setDemoBusy(uid);
    try {
      await signInAsDemo(uid);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Demo sign-in failed.');
    } finally {
      setDemoBusy(null);
    }
  };

  const handleReset = async (event: FormEvent) => {
    event.preventDefault();
    setResetMessage(null);
    setResetBusy(true);
    try {
      await resetPassword(resetEmail);
      setResetMessage('If that address belongs to an account, a reset email has been sent.');
    } catch (err) {
      setResetMessage(err instanceof Error ? err.message : 'Could not send the reset email.');
    } finally {
      setResetBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-full flex-col overflow-hidden bg-[#05080e]">
      <img
        src="/images/login-building.jpg?v=2"
        alt=""
        aria-hidden="true"
        className="absolute inset-0 h-full w-full object-cover object-center"
      />
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-[linear-gradient(180deg,rgba(4,12,26,0.72)_0%,rgba(6,20,32,0.34)_42%,rgba(4,9,16,0.86)_100%)]"
      />

      <div className="relative z-10 flex flex-1 flex-col items-center px-4 py-8 sm:py-10">
        <div className="flex flex-col items-center text-center">
          <BrandMark className="h-16 w-14 drop-shadow-[0_8px_20px_rgba(0,0,0,0.35)]" />
          <h1 className="mt-3 text-[28px] font-semibold tracking-tight text-white sm:text-[32px]">
            Mahfooz Homes
          </h1>
          <p className="mt-1 text-[13.5px] font-medium text-white/80">Secure Your Entrance</p>
        </div>

        <div className="glass-modal mt-6 w-full max-w-[404px] animate-modal-in rounded-3xl p-5 shadow-glass-lg sm:p-7">
          {(error || authError) && (
            <Alert tone="danger" className="mb-4">
              {error ?? authError}
            </Alert>
          )}

          <form className="space-y-3.5" onSubmit={handleSubmit} noValidate>
            <div className="relative">
              <Icon
                name="user"
                className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-navy-400"
              />
              <Input
                id="email"
                type="email"
                autoComplete="email"
                aria-label="Email Address"
                required
                placeholder="Email Address"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className="h-12 pl-11"
              />
            </div>

            <div className="relative">
              <Icon
                name="lock"
                className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-navy-400"
              />
              <Input
                id="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                aria-label="Password"
                required
                placeholder="Password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="h-12 pl-11 pr-11"
              />
              <button
                type="button"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-2 text-navy-400 transition hover:bg-navy-50 hover:text-navy-700"
              >
                <Icon name="eye" className="h-[18px] w-[18px]" />
              </button>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setResetEmail(email);
                  setResetMessage(null);
                  setResetOpen(true);
                }}
                className="text-[12px] font-medium text-brand-300 hover:text-brand-300"
              >
                Forgot password?
              </button>
            </div>

            <Button
              type="submit"
              size="lg"
              fullWidth
              loading={signingIn}
              disabled={!ready || loading}
              className="h-12 rounded-lg text-[14px]"
            >
              Sign In
            </Button>
          </form>

          <div className="my-4 flex items-center gap-3">
            <span className="h-px flex-1 bg-white/10" />
            <span className="text-[12px] text-navy-400">or</span>
            <span className="h-px flex-1 bg-white/10" />
          </div>

          <button
            type="button"
            onClick={() => void handleGoogle()}
            disabled={googleBusy || signingIn}
            className="flex h-11 w-full items-center justify-center gap-2.5 rounded-xl border border-white/10 bg-[#192234] text-[13px] font-medium text-navy-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] transition hover:bg-white/[0.1] hover:border-white/20 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {googleBusy ? <Spinner className="h-4 w-4" /> : <GoogleMark />}
            Continue with Google
          </button>

          {demoMode && (
            <div className="mt-4 rounded-xl border border-white/10 bg-[#0f1622] p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-navy-500">
                  Demo accounts
                </p>
                <span className="rounded-md bg-[#192234] px-2 py-0.5 text-[10.5px] font-medium text-navy-500">
                  password: {DEMO_PASSWORD}
                </span>
              </div>
              <div className="mt-2 space-y-1">
                {loading ? (
                  <div className="flex items-center gap-2 py-2 text-[12px] text-navy-400">
                    <Spinner className="h-4 w-4" /> Loading demo accounts…
                  </div>
                ) : (
                  demoAccounts.map((account) => (
                    <button
                      key={account.uid}
                      type="button"
                      onClick={() => void handleDemo(account.uid)}
                      disabled={demoBusy !== null}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.07]"
                    >
                      <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-emerald-400/15 text-[10px] font-semibold text-emerald-200 ring-1 ring-emerald-300/25">
                        {account.displayName
                          .split(' ')
                          .map((part) => part[0])
                          .slice(0, 2)
                          .join('')}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-navy-800">
                        {account.displayName}
                      </span>
                      <span className="text-[10.5px] text-navy-400">{ROLE_SHORT[account.role]}</span>
                      {demoBusy === account.uid ? (
                        <Spinner className="h-3.5 w-3.5 text-brand-300" />
                      ) : (
                        <Icon name="arrowRight" className="h-3.5 w-3.5 text-navy-300" />
                      )}
                    </button>
                  ))
                )}
              </div>
              <p className="mt-2 text-[10.5px] leading-relaxed text-navy-400">
                Demo sign-in bypasses real authentication and never represents real credentials. No hardware is connected.
              </p>
            </div>
          )}
        </div>

        <p className="mt-auto pt-8 text-center text-[12px] font-medium text-white/70">
          Smart Multi-Floor Access Control
        </p>
      </div>

      <Modal
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        title="Reset password"
        description="We will email a secure reset link if the address belongs to an account."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setResetOpen(false)}>
              Close
            </Button>
            <Button onClick={(event) => void handleReset(event as unknown as FormEvent)} loading={resetBusy}>
              Send reset link
            </Button>
          </>
        }
      >
        <form onSubmit={handleReset}>
          <Field label="Email address" htmlFor="reset-email">
            <Input
              id="reset-email"
              type="email"
              required
              value={resetEmail}
              onChange={(event) => setResetEmail(event.target.value)}
              placeholder="you@building.com"
            />
          </Field>
          {resetMessage && (
            <Alert tone={resetMessage.includes('sent') ? 'success' : 'warning'} className="mt-3">
              {resetMessage}
            </Alert>
          )}
          {demoMode && (
            <p className="mt-3 text-[11.5px] leading-relaxed text-navy-400">
              Demo mode has no email delivery. Configure a live authentication backend to enable resets.
            </p>
          )}
        </form>
      </Modal>

      <button
        type="button"
        className="sr-only"
        onClick={() => toast.info('Demo mode', 'Sign in with a demo account to explore the app.')}
      >
        Demo help
      </button>
    </div>
  );
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" className="h-[18px] w-[18px]" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M45.1 24.5c0-1.6-.1-2.8-.4-4H24v7.3h12c-.2 2-1.5 5-4.4 7l6.7 5.2c4-3.7 6.8-9.2 6.8-15.5z"
      />
      <path
        fill="#34A853"
        d="M24 46c6 0 11-2 14.6-5.4l-7-5.4c-1.9 1.3-4.5 2.2-7.6 2.2-5.8 0-10.8-3.8-12.6-9.1L4.2 34C7.8 41.1 15.3 46 24 46z"
      />
      <path fill="#FBBC05" d="M11.4 28.3A13 13 0 0 1 10.7 24c0-1.5.3-3 .7-4.3L4.2 14A22 22 0 0 0 2 24c0 3.6.9 7 2.2 10z" />
      <path
        fill="#EA4335"
        d="M24 10.9c3.3 0 6.2 1.2 8.5 3.4l6.3-6.3C35 4.4 30 2 24 2 15.3 2 7.8 6.9 4.2 14l7.2 5.7c1.8-5.3 6.8-8.8 12.6-8.8z"
      />
    </svg>
  );
}
