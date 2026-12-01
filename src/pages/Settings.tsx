import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  Field,
  Input,
  PageHeader,
  StatusPill,
  Toggle,
  useToast,
} from '../components/ui';
import { useInstallPrompt } from '../hooks/useInstallPrompt';
import { apiBaseUrl, intercomEnabled, streamGatewayUrl } from '../lib/env';
import { formatDateTime, relativeTime } from '../lib/format';
import {
  PERMISSION_LABELS,
  permissionsForUser,
  ROLE_LABELS,
  type Permission,
} from '../lib/permissions';
import { useAuth, useData } from '../state/AppProvider';

const PERMISSION_ORDER: Permission[] = [
  'users.manage',
  'credentials.manage',
  'tenants.manage',
  'invitations.manage',
  'devices.manage',
  'cameras.manage',
  'cameras.view',
  'events.viewAll',
  'events.viewOwn',
  'device.remoteUnlock',
  'settings.manage',
  'intercom.use',
];

export function Settings() {
  const { user, tenant, mode, demoMode, signOut, resetPassword, toggleRemoteUnlock } = useAuth();
  const data = useData();
  const toast = useToast();
  const { canInstall, installed, promptInstall } = useInstallPrompt();
  const [resetBusy, setResetBusy] = useState(false);
  const [demoResetOpen, setDemoResetOpen] = useState(false);
  const [demoResetBusy, setDemoResetBusy] = useState(false);
  const [prefs, setPrefs] = useState(() => readPrefs());

  if (!user) return null;
  const permissions = permissionsForUser(user);

  const updatePref = (key: keyof NotifyPrefs, value: boolean) => {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    try {
      localStorage.setItem('smart-access-pro.notify-prefs', JSON.stringify(next));
    } catch {
      // preferences are best-effort
    }
  };

  const sendReset = async () => {
    setResetBusy(true);
    try {
      await resetPassword(user.email);
      toast.success('Password reset email sent', 'Check your inbox for the secure link.');
    } catch (err) {
      toast.error('Could not send reset email', err instanceof Error ? err.message : undefined);
    } finally {
      setResetBusy(false);
    }
  };

  const handleInstall = async () => {
    const result = await promptInstall();
    if (result === 'accepted') toast.success('Installation started', 'Mahfooz Homes will appear with your apps.');
    else if (result === 'dismissed') toast.info('Installation dismissed');
    else toast.info('Install from your browser menu', 'Use “Install app” or “Add to Home Screen” in the browser menu.');
  };

  const resetDemo = async () => {
    setDemoResetBusy(true);
    try {
      await data.resetDemoData();
      toast.success('Demo data reset', 'Sample records were restored.');
      setDemoResetOpen(false);
    } catch (err) {
      toast.error('Could not reset demo data', err instanceof Error ? err.message : undefined);
    } finally {
      setDemoResetBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Settings"
        description="Account, permissions, security and connection status."
        badge={demoMode ? <Badge tone="demo">Demo mode</Badge> : <Badge tone="success" dot>Live backend</Badge>}
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Account" description="Your identity and role." />
          <div className="card-pad space-y-4">
            <div className="flex items-center gap-3">
              <span className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-navy-100 text-sm font-semibold text-navy-600">
                {user.displayName
                  .split(' ')
                  .map((p) => p[0])
                  .slice(0, 2)
                  .join('')}
              </span>
              <div className="min-w-0">
                <p className="truncate text-[14px] font-semibold text-navy-900">{user.displayName}</p>
                <p className="truncate text-[12px] text-navy-400">{user.email}</p>
              </div>
              <Badge tone="brand" className="ml-auto">
                {ROLE_LABELS[user.role]}
              </Badge>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Account email" htmlFor="set-email">
                <Input id="set-email" value={user.email} readOnly className="bg-navy-50" />
              </Field>
              <Field label="Phone" htmlFor="set-phone" optional>
                <Input id="set-phone" value={user.phone ?? ''} readOnly className="bg-navy-50" placeholder="Not set" />
              </Field>
            </div>
            <p className="text-[11.5px] leading-relaxed text-navy-400">
              Profile changes are managed by an administrator in the current release. Contact the owner to
              update your name, phone or entrance assignment.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                icon="key"
                onClick={() => void sendReset()}
                loading={resetBusy}
                disabled={demoMode}
              >
                Send password reset
              </Button>
              <Button variant="ghost" icon="logout" onClick={() => void signOut()}>
                Sign out
              </Button>
            </div>
            {demoMode && (
              <p className="text-[11px] text-navy-400">
                Demo accounts use the shared demo password; resets need a live authentication backend.
              </p>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Permissions"
            description="Enforced by the backend and security rules, not just by the interface."
            action={<Badge tone="neutral">{permissions.size} granted</Badge>}
          />
          <div className="card-pad space-y-4">
            <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {PERMISSION_ORDER.map((permission) => {
                const granted = permissions.has(permission);
                return (
                  <li key={permission} className="flex items-center gap-2 text-[12.5px]">
                    <span
                      className={
                        granted
                          ? 'inline-flex h-4 w-4 items-center justify-center rounded-full bg-emerald-400/20 text-emerald-200'
                          : 'inline-flex h-4 w-4 items-center justify-center rounded-full bg-navy-100 text-navy-400'
                      }
                    >
                      <Icon name={granted ? 'check' : 'close'} className="h-2.5 w-2.5" />
                    </span>
                    <span className={granted ? 'text-navy-700' : 'text-navy-400'}>
                      {PERMISSION_LABELS[permission]}
                    </span>
                  </li>
                );
              })}
            </ul>
            {tenant && (
              <div className="border-t border-white/10 pt-4">
                <Toggle
                  checked={user.remoteUnlockEnabled}
                  onChange={(next) => void toggleRemoteUnlock(next)}
                  label="Remote access requests"
                  description="Only a permission switch. Every unlock still requires backend authorisation and controller acknowledgement."
                />
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="System status" description="Configuration this deployment is using." />
          <div className="card-pad space-y-3 text-[12.5px]">
            <Row label="Data source" value={mode === 'demo' ? 'Local demo dataset' : 'Supabase'} badge={<Badge tone={mode === 'demo' ? 'demo' : 'success'}>{mode === 'demo' ? 'DEMO' : 'Live'}</Badge>} />
            <Row label="Authentication" value={mode === 'demo' ? 'Demo sign-in' : 'Supabase Authentication'} />
            <Row
              label="Device API"
              value={apiBaseUrl ? 'Configured' : 'Not configured (remote commands disabled)'}
              badge={<Badge tone={apiBaseUrl ? 'success' : 'warning'}>{apiBaseUrl ? 'Ready' : 'Missing'}</Badge>}
            />
            <Row
              label="Stream gateway"
              value={streamGatewayUrl ? 'Configured' : 'Not configured'}
              badge={<Badge tone={streamGatewayUrl ? 'success' : 'warning'}>{streamGatewayUrl ? 'Ready' : 'Missing'}</Badge>}
            />
            <Row
              label="Video intercom"
              value={intercomEnabled ? 'UI enabled' : 'Disabled'}
              badge={<Badge tone={intercomEnabled ? 'info' : 'neutral'}>{intercomEnabled ? 'On' : 'Off'}</Badge>}
            />
            <div className="border-t border-white/10 pt-3">
              <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">
                Controllers
              </p>
              <ul className="space-y-2">
                {data.devices.map((device) => (
                  <li key={device.deviceId} className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-[12.5px] font-medium text-navy-800">{device.deviceName}</p>
                      <p className="truncate text-[11px] text-navy-400">
                        Heartbeat {relativeTime(device.lastSeen)} · Wi-Fi status not exposed to the app
                      </p>
                    </div>
                    <StatusPill status={device.status} />
                  </li>
                ))}
                {data.devices.length === 0 && <li className="text-[12px] text-navy-400">No controllers registered.</li>}
              </ul>
              <p className="mt-2 text-[11px] leading-relaxed text-navy-400">
                Wi-Fi credentials and device tokens live in firmware and server-side secrets. They are never
                stored in this app or returned to the browser.
              </p>
            </div>
            <div className="border-t border-white/10 pt-3">
              <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">
                Recent backend events
              </p>
              <ul className="space-y-1.5">
                {data.accessEvents.slice(0, 3).map((event) => (
                  <li key={event.eventId} className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12px] text-navy-600">{event.userName} · {event.entranceName}</span>
                    <span className="shrink-0 text-[11px] text-navy-400">{formatDateTime(event.timestamp)}</span>
                  </li>
                ))}
                {data.accessEvents.length === 0 && <li className="text-[12px] text-navy-400">No events recorded.</li>}
              </ul>
              <Link to="/events" className="mt-2 inline-flex items-center gap-1 text-[12px] font-medium text-brand-300 hover:text-brand-300">
                Open access stream <Icon name="chevronRight" className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader title="Notifications" description="Stored on this device. Server-side push delivery is not configured yet." />
            <div className="card-pad space-y-4">
              <Toggle
                checked={prefs.denied}
                onChange={(next) => updatePref('denied', next)}
                label="Security alerts for denied access"
                description="Show a banner in the app when a denied event is received while you are signed in."
              />
              <Toggle
                checked={prefs.offline}
                onChange={(next) => updatePref('offline', next)}
                label="Controller offline alerts"
                description="Highlight controllers that stop reporting heartbeats."
              />
              <Toggle
                checked={prefs.invitations}
                onChange={(next) => updatePref('invitations', next)}
                label="Tenant invitation activity"
                description="Show invitation usage and revocation in the app."
              />
            </div>
          </Card>

          <Card>
            <CardHeader title="Installable app" description="Works in the browser, or install it as an app." />
            <div className="card-pad space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-[13px] font-medium text-navy-800">
                    {installed ? 'Installed' : canInstall ? 'Ready to install' : 'Browser installation'}
                  </p>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-navy-400">
                    Offline shell caching is enabled; credentials, commands and camera streams are never
                    cached.
                  </p>
                </div>
                <Badge tone={installed ? 'success' : canInstall ? 'info' : 'neutral'}>
                  {installed ? 'Installed' : canInstall ? 'Available' : 'Manual'}
                </Badge>
              </div>
              <Button variant="secondary" icon="download" onClick={() => void handleInstall()} disabled={installed}>
                {installed ? 'Already installed' : canInstall ? 'Install Mahfooz Homes' : 'Show install instructions'}
              </Button>
            </div>
          </Card>

          {demoMode && (
            <Card>
              <CardHeader title="Demo data" description="Restore the sample dataset used for demonstrations." />
              <div className="card-pad space-y-3">
                <Alert tone="warning">
                  Demo records are never mixed with real data. Resetting replaces local demo changes only.
                </Alert>
                <Button variant="danger" icon="refresh" onClick={() => setDemoResetOpen(true)}>
                  Reset demo data
                </Button>
              </div>
            </Card>
          )}

          <Card>
            <CardHeader title="Documentation" description="Protocol and deployment references in the repository." />
            <ul className="card-pad space-y-2 text-[12.5px] text-navy-600">
              {[
                'README.md — setup, demo mode and deployment',
                'docs/esp32-protocol.md — device API and command lifecycle',
                'docs/camera-gateway.md — RTSP/ONVIF to WebRTC/HLS',
                'docs/alexa-sinricpro.md — Alexa / Sinric Pro coordination',
                'docs/testing-checklist.md — verification checklist',
              ].map((item) => (
                <li key={item} className="flex items-center gap-2">
                  <Icon name="link" className="h-3.5 w-3.5 text-navy-300" />
                  <span className="font-mono text-[11.5px]">{item}</span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>

      <p className="mt-6 text-center text-[11px] text-navy-400">
        Mahfooz Homes · v1.0.0 · {mode === 'demo' ? 'Demo deployment' : 'Connected deployment'}
      </p>

      <ConfirmDialog
        open={demoResetOpen}
        title="Reset demo data?"
        description="All local demo changes will be replaced with the original sample dataset."
        confirmLabel="Reset demo data"
        busy={demoResetBusy}
        onConfirm={() => void resetDemo()}
        onCancel={() => setDemoResetOpen(false)}
      />
    </div>
  );
}

interface NotifyPrefs {
  denied: boolean;
  offline: boolean;
  invitations: boolean;
}

function readPrefs(): NotifyPrefs {
  const fallback: NotifyPrefs = { denied: true, offline: true, invitations: true };
  try {
    const raw = localStorage.getItem('smart-access-pro.notify-prefs');
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<NotifyPrefs>;
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

function Row({
  label,
  value,
  badge,
}: {
  label: string;
  value: string;
  badge?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-[12.5px] font-medium text-navy-800">{label}</p>
        <p className="truncate text-[11px] text-navy-400">{value}</p>
      </div>
      {badge}
    </div>
  );
}
