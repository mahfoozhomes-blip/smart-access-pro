import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon, Logo } from '../components/Icon';
import { Alert, Badge, Button, Card, Spinner } from '../components/ui';
import { saveInviteLaunchToken } from '../lib/pwaLaunch';
import {
  getTenantLinkStatus,
  loadTenantLinkSession,
  requestTenantLinkUnlock,
  type TenantLinkSession,
} from '../services/tenantLink';

type Outcome = {
  tone: 'info' | 'success' | 'warning' | 'danger';
  title: string;
  detail: string;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function TenantLinkAccess() {
  const { token } = useParams<{ token: string }>();
  const mounted = useRef(true);
  const [session, setSession] = useState<TenantLinkSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'sending' | 'waiting'>('idle');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // The phone view reacts on tap: "Unlocking" while the request is in flight,
  // then "Unlocked" once the command is queued. The controller acknowledgement
  // confirms it, and a rejection or expiry reverts the optimistic state.
  const [optimistic, setOptimistic] = useState<'idle' | 'unlocking' | 'unlocked'>('idle');
  const optimisticTimer = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (optimisticTimer.current !== null) window.clearTimeout(optimisticTimer.current);
    };
  }, []);

  const clearOptimisticSoon = (delayMs: number) => {
    if (optimisticTimer.current !== null) window.clearTimeout(optimisticTimer.current);
    optimisticTimer.current = window.setTimeout(() => setOptimistic('idle'), delayMs);
  };

  const load = async () => {
    if (!token) {
      setError('This invitation link is incomplete.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setOutcome(null);
    try {
      const next = await loadTenantLinkSession(token);
      if (!mounted.current) return;
      setSession(next);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof Error ? err.message : 'This link could not be opened.');
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  useEffect(() => {
    // Remember this shareable link so a home-screen launch from `/` reopens it.
    if (token) saveInviteLaunchToken(token);
    void load();
    // The token is the only input; load is intentionally recreated per token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Re-reads the link's live permission without touching the visible outcome.
  // The owner can revoke or restore Remote access while this page is open, so a
  // cached session must never keep the button disabled (or enabled) after the
  // server has changed its mind.
  const refreshSession = async (): Promise<TenantLinkSession | null> => {
    if (!token) return null;
    try {
      const next = await loadTenantLinkSession(token);
      if (mounted.current) setSession(next);
      return next;
    } catch {
      return null;
    }
  };

  // Re-check the link for as long as the page is open, whatever the current
  // answer. Revoking the key, or revoking the owner's Remote access, must
  // disable the button within one interval even if this page was already open
  // and had cached an unlockable session; re-enabling restores it just as fast.
  useEffect(() => {
    if (!token || loading || error) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void loadTenantLinkSession(token)
        .then((next) => {
          if (!cancelled && mounted.current) setSession(next);
        })
        .catch(() => {
          // Keep the current explanation; the next check may succeed.
        });
    }, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [token, loading, error]);

  const unlock = async () => {
    if (!token || busy) return;
    setBusy(true);
    setPhase('sending');
    setOutcome(null);
    setOptimistic('unlocking');
    if (optimisticTimer.current !== null) {
      window.clearTimeout(optimisticTimer.current);
      optimisticTimer.current = null;
    }
    try {
      // No extra session read here: the unlock request resolves the key, the
      // tenancy and the person's Remote switch server-side on every call, so the
      // authoritative answer comes back with the command. Pre-checking first
      // doubled the round trips in front of the relay for no extra safety.
      const request = await requestTenantLinkUnlock(token);
      if (!mounted.current) return;
      setPhase('waiting');
      // The command is queued: show the door as releasing now, not after the
      // controller's acknowledgement poll.
      setOptimistic('unlocked');
      clearOptimisticSoon(11_500);
      setOutcome({
        tone: 'info',
        title: 'Unlock request sent',
        detail: 'Waiting for the controller to confirm the timed release…',
      });

      for (let attempt = 0; attempt < 30; attempt += 1) {
        // Check quickly at first so a fast acknowledgement is not hidden by the
        // polling interval, then back off to a lighter cadence. The status route
        // reads only the command row, so a short interval is cheap.
        await sleep(attempt < 12 ? 120 : attempt < 20 ? 350 : 700);
        if (!mounted.current) return;
        try {
          const status = await getTenantLinkStatus(token, request.commandId);
          if (!mounted.current) return;
          if (status.status === 'acknowledged') {
            setOutcome({
              tone: 'success',
              title: 'Door unlocked',
              detail: 'The controller confirmed the timed release. The door locks again automatically.',
            });
            return;
          }
          if (status.status === 'failed' || status.status === 'expired') {
            setOptimistic('idle');
            if (optimisticTimer.current !== null) {
              window.clearTimeout(optimisticTimer.current);
              optimisticTimer.current = null;
            }
            setOutcome({
              tone: 'danger',
              title: 'Unlock not confirmed',
              detail: status.errorCode
                ? `The controller reported: ${status.errorCode.replaceAll('-', ' ')}.`
                : 'The request expired before the controller confirmed it. Try again.',
            });
            return;
          }
        } catch {
          // A transient status read must not discard a request that may succeed.
        }
      }
      if (mounted.current) {
        setOutcome({
          tone: 'warning',
          title: 'Request sent',
          detail: 'The controller did not confirm within the wait window. Check the door before trying again.',
        });
      }
    } catch (err) {
      if (mounted.current) {
        setOptimistic('idle');
        setOutcome({
          tone: 'danger',
          title: 'Could not unlock',
          detail: err instanceof Error ? err.message : 'The unlock request failed.',
        });
      }
      // A rejected request may be a revocation; pick up the new state so the
      // button and its explanation match the server immediately.
      void refreshSession();
    } finally {
      if (mounted.current) {
        setBusy(false);
        setPhase('idle');
      }
    }
  };

  return (
    <div className="min-h-full bg-navy-50">
      <header className="border-b border-white/10 bg-[#1b2536]">
        <div className="mx-auto flex max-w-lg items-center gap-2.5 px-5 py-4">
          <Logo className="h-8 w-8" />
          <div>
            <p className="text-[12.5px] font-semibold tracking-tight text-navy-900">Mahfooz Homes</p>
            <p className="text-[10.5px] text-navy-400">Secure tenant access link</p>
          </div>
          <Badge tone="brand" className="ml-auto">
            Tenant
          </Badge>
        </div>
      </header>

      <main className="mx-auto w-full max-w-lg px-4 py-6 sm:px-6">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-navy-500">
            <Spinner className="h-4 w-4" /> Checking this invitation link…
          </div>
        ) : error ? (
          <Card className="p-6 text-center">
            <span className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-coral-500/15 text-coral-300">
              <Icon name="alert" className="h-5 w-5" />
            </span>
            <h1 className="mt-3 text-lg font-semibold text-navy-900">Link unavailable</h1>
            <p className="mt-2 text-[13px] leading-relaxed text-navy-600">{error}</p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              <Button variant="secondary" onClick={() => void load()}>
                Try again
              </Button>
              <Link to="/login">
                <Button variant="ghost">Open app sign-in</Button>
              </Link>
            </div>
          </Card>
        ) : session ? (
          <div className="space-y-3">
            <Card className="overflow-hidden">
              <div className="bg-[#0D2547] px-6 py-7 text-center text-white">
                <span className="mx-auto inline-flex h-14 w-14 items-center justify-center rounded-full bg-white/10 text-white">
                  <Icon name="lock" className="h-7 w-7" />
                </span>
                <p className="mt-3 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/50">
                  Remote door access
                </p>
                <h1 className="mt-1 text-xl font-semibold">{session.tenantName}</h1>
                <p className="mt-1 text-[12.5px] text-white/65">{session.entranceName}</p>
              </div>

              <div className="space-y-4 p-5 sm:p-6">
                <div className="rounded-xl border border-white/10 bg-[#192234] px-4 py-3">
                  <p className="text-[12px] font-semibold text-navy-800">This link only opens the door</p>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-navy-500">
                    It cannot open settings, users, tenants, fingerprints, RFID cards, cameras or any
                    other administration screen. Every unlock is recorded for the owner with the Tenant tag.
                  </p>
                </div>

                {!session.canUnlock && (
                  <Alert
                    tone={session.revoked ? 'danger' : 'warning'}
                    title={session.revoked ? 'Remote access revoked' : 'Remote unlock unavailable'}
                  >
                    {session.reason ?? 'The controller is not ready. Ask the owner to check it.'}
                    {session.revoked &&
                      ' This page re-checks every few seconds and works again as soon as the owner re-enables Remote.'}
                  </Alert>
                )}

                {optimistic !== 'idle' && (
                  <div
                    role="status"
                    aria-live="polite"
                    className={
                      optimistic === 'unlocked'
                        ? 'animate-confirm-pop flex items-center gap-3 rounded-xl border border-emerald-300/30 bg-emerald-400/[0.12] px-4 py-3'
                        : 'flex items-center gap-3 rounded-xl border border-white/10 bg-[#192234] px-4 py-3'
                    }
                  >
                    <span
                      className={
                        optimistic === 'unlocked'
                          ? 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-400/15 text-emerald-200'
                          : 'inline-flex h-8 w-8 shrink-0 items-center justify-center'
                      }
                    >
                      {optimistic === 'unlocked' ? (
                        <Icon name="unlock" className="h-4 w-4" />
                      ) : (
                        <Spinner className="h-4 w-4" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-semibold text-navy-900">
                        {optimistic === 'unlocked' ? 'Door unlocked' : 'Unlocking door…'}
                      </p>
                      <p className="text-[11px] text-navy-400">
                        {optimistic === 'unlocked'
                          ? 'Timed release started. The door locks again automatically.'
                          : 'Sending the request to the controller now.'}
                      </p>
                    </div>
                  </div>
                )}

                {outcome && (
                  <Alert tone={outcome.tone} title={outcome.title}>
                    {outcome.detail}
                  </Alert>
                )}

                <button
                  type="button"
                  onClick={() => void unlock()}
                  disabled={!session.canUnlock || busy}
                  className={
                    session.canUnlock && !busy
                      ? 'flex h-16 w-full items-center justify-center gap-3 rounded-2xl bg-brand-600 text-[15px] font-semibold text-white shadow-card transition hover:bg-brand-700 active:scale-[0.99]'
                      : 'flex h-16 w-full items-center justify-center gap-3 rounded-2xl bg-navy-100 text-[15px] font-semibold text-navy-400'
                  }
                >
                  {busy ? (
                    <>
                      <Spinner className="h-4 w-4" />
                      {optimistic === 'unlocked'
                        ? 'Unlocked — releasing…'
                        : phase === 'sending'
                          ? 'Unlocking…'
                          : 'Waiting for controller…'}
                    </>
                  ) : (
                    <>
                      <Icon name={session.revoked ? 'lock' : 'unlock'} className="h-5 w-5" />
                      {session.revoked ? 'Remote access revoked' : 'Unlock Door'}
                    </>
                  )}
                </button>
                <p className="text-center text-[11px] leading-relaxed text-navy-400">
                  This requests a short timed release. It never holds the door open and cannot change
                  access permissions.
                </p>
              </div>
            </Card>

            <p className="px-2 text-center text-[10.5px] leading-relaxed text-navy-400">
              Keep this link private. Anyone with it can request the same remote unlock until the owner
              revokes it. The owner can see every request in Access Logs.
            </p>
          </div>
        ) : null}
      </main>
    </div>
  );
}
