import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/layout/AppShell';
import { Alert, Button, Spinner } from './components/ui';
import { Logo } from './components/Icon';
import { can, ROLE_LABELS, type Permission } from './lib/permissions';
import { AppProvider, useAuth } from './state/AppProvider';
import { ToastProvider } from './components/ui';
import { isStandaloneLaunch, loadInviteLaunchToken } from './lib/pwaLaunch';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { RemoteAccess } from './pages/RemoteAccess';
import { Cameras } from './pages/Cameras';
import { AccessEvents } from './pages/AccessEvents';
import { Devices } from './pages/Devices';
import { Fingerprints } from './pages/Fingerprints';
import { RfidCards } from './pages/RfidCards';
import { Proximity } from './pages/Proximity';
import { Tenants } from './pages/Tenants';
import { Invitations } from './pages/Invitations';
import { InviteAccept } from './pages/InviteAccept';
import { TenantLinkAccess } from './pages/TenantLinkAccess';
import { ProximityPairing } from './pages/ProximityPairing';
import { Settings } from './pages/Settings';

export function App() {
  return (
    <AppProvider>
      <BrowserRouter>
        <ToastProvider>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/invite/help" element={<InviteAccept />} />
            <Route path="/invite/:token" element={<TenantLinkAccess />} />
            <Route path="/pair/:token" element={<ProximityPairing />} />
            <Route element={<RequireAuth />}>
              <Route element={<AppShell />}>
                <Route index element={<Dashboard />} />
                <Route
                  path="remote-access"
                  element={
                    <RequirePermission permission="device.remoteUnlock">
                      <RemoteAccess />
                    </RequirePermission>
                  }
                />
                <Route
                  path="cameras"
                  element={
                    <RequirePermission permission="cameras.view">
                      <Cameras />
                    </RequirePermission>
                  }
                />
                <Route path="events" element={<AccessEvents />} />
                <Route
                  path="devices"
                  element={
                    <RequirePermission permission="devices.manage">
                      <Devices />
                    </RequirePermission>
                  }
                />
                <Route
                  path="fingerprints"
                  element={
                    <RequirePermission permission="credentials.manage">
                      <Fingerprints />
                    </RequirePermission>
                  }
                />
                <Route
                  path="rfid"
                  element={
                    <RequirePermission permission="credentials.manage">
                      <RfidCards />
                    </RequirePermission>
                  }
                />
                <Route
                  path="proximity"
                  element={
                    <RequirePermission permission="credentials.manage">
                      <Proximity />
                    </RequirePermission>
                  }
                />
                <Route
                  path="tenants"
                  element={
                    <RequirePermission permission="tenants.manage">
                      <Tenants />
                    </RequirePermission>
                  }
                />
                <Route
                  path="invitations"
                  element={
                    <RequirePermission permission="invitations.manage">
                      <Invitations />
                    </RequirePermission>
                  }
                />
                <Route path="settings" element={<Settings />} />
              </Route>
            </Route>
            <Route path="*" element={<NotFound />} />
          </Routes>
        </ToastProvider>
      </BrowserRouter>
    </AppProvider>
  );
}

function RequireAuth() {
  const { ready, user, profilePending } = useAuth();
  const location = useLocation();

  if (!ready) return <Splash />;
  if (profilePending) return <PendingApproval />;
  if (!user) {
    // An installed app opened from a shareable link at `/` reopens that link.
    if (location.pathname === '/' && isStandaloneLaunch()) {
      const token = loadInviteLaunchToken();
      if (token) return <Navigate to={`/invite/${encodeURIComponent(token)}`} replace />;
    }
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  return <Outlet />;
}

function RequirePermission({ permission, children }: { permission: Permission; children: React.ReactNode }) {
  const { user } = useAuth();
  if (!can(user, permission)) return <Forbidden />;
  return <>{children}</>;
}

function Splash() {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-4">
      <Logo className="h-12 w-12" />
      <div className="flex items-center gap-2 text-sm text-navy-500">
        <Spinner className="h-4 w-4" />
        Loading Mahfooz Homes…
      </div>
    </div>
  );
}

function PendingApproval() {
  const { signOut, user } = useAuth();
  return (
    <div className="flex min-h-full items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-2.5">
          <Logo />
          <span className="text-sm font-semibold tracking-tight">Mahfooz Homes</span>
        </div>
        <div className="card card-pad">
          <h1 className="text-lg font-semibold">Account awaiting approval</h1>
          <p className="mt-2 text-[13px] leading-relaxed text-navy-600">
            Your sign-in succeeded, but no access profile is linked to it yet. Ask the building owner to
            invite you or to add your account with an entrance permission.
          </p>
          <Alert tone="warning" className="mt-4" title="No access profile">
            Until an administrator assigns a role, this account has no permissions — no cameras, no
            entrance access and no remote unlock.
          </Alert>
          <div className="mt-5 flex gap-2">
            <Button variant="secondary" onClick={() => void signOut()}>
              Sign out
            </Button>
            <Link
              to="/invite/help"
              className="inline-flex h-10 items-center rounded-xl px-3 text-sm font-medium text-brand-300 hover:bg-emerald-400/10"
            >
              I have an invitation
            </Link>
          </div>
          {user && <p className="mt-3 text-xs text-navy-400">Signed in as {user.email}</p>}
        </div>
      </div>
    </div>
  );
}

function Forbidden() {
  const { user } = useAuth();
  return (
    <div className="mx-auto max-w-lg py-10">
      <div className="card card-pad text-center">
        <span className="mx-auto mb-3 inline-flex h-11 w-11 items-center justify-center rounded-full bg-coral-500/15 text-coral-300">
          !
        </span>
        <h1 className="text-lg font-semibold">Permission required</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-navy-600">
          Your role ({user ? ROLE_LABELS[user.role] : 'unknown'}) does not include access to this page.
          Permissions are enforced by the backend as well as the navigation.
        </p>
        <Link to="/" className="mt-5 inline-flex">
          <Button variant="secondary">Back to dashboard</Button>
        </Link>
      </div>
    </div>
  );
}

function NotFound() {
  return (
    <div className="flex min-h-full items-center justify-center px-4">
      <div className="card card-pad max-w-md text-center">
        <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-navy-400">404</p>
        <h1 className="mt-2 text-lg font-semibold">Page not found</h1>
        <p className="mt-2 text-[13px] text-navy-500">That page does not exist or has moved.</p>
        <Link to="/" className="mt-5 inline-flex">
          <Button>Go to dashboard</Button>
        </Link>
      </div>
    </div>
  );
}
