import { Link, useParams } from 'react-router-dom';
import { Icon, Logo } from '../components/Icon';
import { Alert, Badge, Button, Spinner, StatusPill } from '../components/ui';
import { formatDateTime } from '../lib/format';
import type { Invitation } from '../lib/types';
import { useAuth, useData } from '../state/AppProvider';

export function InviteAccept() {
  const { token } = useParams<{ token: string }>();
  const { user, demoMode } = useAuth();
  const data = useData();

  const invitation = data.invitations.find((item) => item.token === token);
  const needsSignIn = false;

  return (
    <div className="flex min-h-full flex-col bg-navy-50">
      <header className="border-b border-white/10 bg-[#1b2536]">
        <div className="mx-auto flex max-w-3xl items-center gap-2.5 px-5 py-4">
          <Logo className="h-8 w-8" />
          <div>
            <p className="text-[12.5px] font-semibold tracking-tight text-navy-900">Mahfooz Homes</p>
            <p className="text-[10.5px] text-navy-400">Secure Your Entrance. Connect Your Home.</p>
          </div>
          <div className="ml-auto">
            {demoMode && <Badge tone="demo">Demo</Badge>}
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-3xl flex-1 items-start px-4 py-8 sm:px-6">
        {data.loading ? (
          <div className="flex w-full items-center justify-center gap-2 py-16 text-sm text-navy-500">
            <Spinner className="h-4 w-4" /> Verifying invitation…
          </div>
        ) : needsSignIn ? (
          <div className="card card-pad w-full">
            <h1 className="text-lg font-semibold">Sign in to verify your invitation</h1>
            <p className="mt-2 text-[13px] leading-relaxed text-navy-600">
              Invitation details are only readable by an account, never by an anonymous browser. Sign in or
              create your account and the backend will verify this token and apply the invitations
              permissions.
            </p>
            <div className="mt-5 flex gap-2">
              <Link to="/login">
                <Button>Sign in to continue</Button>
              </Link>
            </div>
            <p className="mt-3 font-mono text-[11px] text-navy-400">Token {token?.slice(0, 12)}…</p>
          </div>
        ) : token === 'help' || !invitation ? (
          <div className="card card-pad w-full">
            <h1 className="text-lg font-semibold">
              {token === 'help' ? 'How invitations work' : 'Invitation not found'}
            </h1>
            <p className="mt-2 text-[13px] leading-relaxed text-navy-600">
              {token === 'help'
                ? 'Your building administrator creates an invitation for your entrance and shares the link with you. Opening it verifies the invitation and lets you sign in or create your account.'
                : 'This link is invalid, has already been used to the maximum number of times, or was replaced. Ask your building administrator for a new invitation.'}
            </p>
            <div className="mt-5">
              <Link to="/login">
                <Button variant="secondary">Go to sign in</Button>
              </Link>
            </div>
          </div>
        ) : (
          <InvitationCard invitation={invitation} signedIn={Boolean(user)} entranceName={data.entrances.find((e) => e.entranceId === invitation.entranceId)?.name} />
        )}
      </main>
    </div>
  );
}

function effectiveStatus(invitation: Invitation): Invitation['status'] {
  if (invitation.status === 'revoked') return 'revoked';
  if (invitation.uses >= invitation.maxUses) return 'used';
  if (!invitation.noExpiry && new Date(invitation.validUntil).getTime() < Date.now()) return 'expired';
  return invitation.status;
}

function InvitationCard({
  invitation,
  signedIn,
  entranceName,
}: {
  invitation: Invitation;
  signedIn: boolean;
  entranceName?: string;
}) {
  const status = effectiveStatus(invitation);
  const active = status === 'active';

  return (
    <div className="w-full space-y-4">
      <div className="card card-pad">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-navy-400">
              Invitation
            </p>
            <h1 className="mt-1 text-xl font-semibold tracking-tight">Welcome, {invitation.tenantName}</h1>
            <p className="mt-1 text-[13px] text-navy-500">
              You have been invited to access {entranceName ?? 'an entrance'}.
            </p>
          </div>
          <StatusPill status={status} />
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Fact label="Entrance" value={entranceName ?? '—'} icon="home" />
          <Fact label="Permission" value={invitation.permissionLevel.replace('-', ' ')} icon="key" />
          <Fact
            label="Valid until"
            value={invitation.noExpiry ? 'No expiry (until revoked)' : formatDateTime(invitation.validUntil)}
            icon="clock"
          />
          <Fact label="Uses" value={`${invitation.uses} of ${invitation.maxUses}`} icon="shield" />
        </div>

        {!active && (
          <Alert tone={status === 'used' ? 'warning' : 'danger'} className="mt-5" title={`Invitation ${status}`}>
            {status === 'expired'
              ? 'The validity window has ended. Ask the administrator for a new invitation.'
              : status === 'revoked'
                ? 'This invitation was revoked by the administrator.'
                : 'This invitation has reached its usage limit.'}
          </Alert>
        )}

        {active && (
          <div className="mt-5 space-y-3">
            {signedIn ? (
              <Link to="/">
                <Button size="lg" fullWidth icon="arrowRight">
                  Continue to your dashboard
                </Button>
              </Link>
            ) : (
              <Link to="/login">
                <Button size="lg" fullWidth icon="arrowRight">
                  Sign in or create your account
                </Button>
              </Link>
            )}
            <p className="text-[11.5px] leading-relaxed text-navy-400">
              After you sign in, an administrator links this invitation to your account and grants exactly
              the permissions above. The link contains no device or camera credentials.
            </p>
          </div>
        )}
      </div>

      <div className="card card-pad">
        <p className="text-[13px] font-semibold text-navy-900">What happens next</p>
        <ol className="mt-3 space-y-2 text-[12.5px] leading-relaxed text-navy-600">
          {[
            'Sign in with your email address or create an account.',
            'The backend verifies the invitation token and marks it as used.',
            'Your account receives the entrance and permission level shown above.',
            invitation.noExpiry
              ? 'Access stays active until an administrator revokes it.'
              : 'Access validity expires automatically at the date shown.',
          ].map((step, index) => (
            <li key={step} className="flex gap-2.5">
              <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-navy-100 text-[10.5px] font-semibold text-navy-600">
                {index + 1}
              </span>
              {step}
            </li>
          ))}
        </ol>
        <div className="mt-4 flex items-start gap-2 rounded-xl bg-navy-50 px-3.5 py-3 text-[11.5px] leading-relaxed text-navy-500">
          <Icon name="shield" className="mt-0.5 h-4 w-4 shrink-0 text-navy-400" />
          Never forward this link. Anyone who opens it before you do could claim the invitation. Ask the
          administrator to revoke and reissue it if that happens.
        </div>
      </div>
    </div>
  );
}

function Fact({ label, value, icon }: { label: string; value: string; icon: Parameters<typeof Icon>[0]['name'] }) {
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-white/10 px-3 py-2.5">
      <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-navy-50 text-navy-500">
        <Icon name={icon} className="h-4 w-4" />
      </span>
      <div className="min-w-0">
        <p className="text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">{label}</p>
        <p className="truncate text-[13px] font-medium capitalize text-navy-800">{value}</p>
      </div>
    </div>
  );
}
