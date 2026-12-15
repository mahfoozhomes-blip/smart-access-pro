import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { cx } from '../../lib/cx';
import { can, type Permission } from '../../lib/permissions';
import { useAuth, useData } from '../../state/AppProvider';
import { BrandMark, Icon, type IconName } from '../Icon';
import { Avatar, Badge, Button, IconButton } from '../ui';
import { useServiceWorkerUpdate } from '../../hooks/useServiceWorkerUpdate';
import { relativeTime } from '../../lib/format';

interface NavChild {
  to: string;
  label: string;
  icon: IconName;
  permission?: Permission;
}

interface NavEntry {
  to?: string;
  label: string;
  icon: IconName;
  permission?: Permission;
  children?: NavChild[];
}

const NAV: NavEntry[] = [
  { to: '/', label: 'Dashboard', icon: 'dashboard' },
  { to: '/cameras', label: 'Live Camera', icon: 'camera', permission: 'cameras.view' },
  { to: '/events', label: 'Access Logs', icon: 'activity' },
  { to: '/tenants', label: 'Users', icon: 'users', permission: 'tenants.manage' },
  {
    label: 'Access Control',
    icon: 'lock',
    children: [
      { to: '/fingerprints', label: 'Manage Fingerprints', icon: 'fingerprint', permission: 'credentials.manage' },
      { to: '/rfid', label: 'Manage RFID Cards', icon: 'card', permission: 'credentials.manage' },
      { to: '/proximity', label: 'Manage Proximity', icon: 'wifi', permission: 'credentials.manage' },
      { to: '/remote-access', label: 'Remote Access', icon: 'unlock', permission: 'device.remoteUnlock' },
      { to: '/devices', label: 'Controllers', icon: 'chip', permission: 'devices.manage' },
    ],
  },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

const SIDEBAR_WIDTH = 'lg:pl-[232px]';

function visibleNav(user: Parameters<typeof can>[0]): NavEntry[] {
  return NAV.flatMap((entry) => {
    if (entry.children) {
      const children = entry.children.filter((child) => !child.permission || can(user, child.permission));
      return children.length ? [{ ...entry, children }] : [];
    }
    if (entry.permission && !can(user, entry.permission)) return [];
    return [entry];
  });
}

export function AppShell() {
  const { user, demoMode } = useAuth();
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const location = useLocation();

  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  const nav = visibleNav(user);
  const closeDrawer = () => setDrawerOpen(false);

  return (
    <div className="min-h-full">
      <aside
        className={cx(
          'glass-sidebar fixed inset-y-0 left-0 z-30 hidden w-[232px] flex-col border-r border-white/5 transition-transform lg:flex',
          !sidebarVisible && 'lg:hidden',
        )}
        aria-label="Sidebar"
      >
        <SidebarContent nav={nav} />
      </aside>

      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 animate-backdrop-in bg-black/45"
            onClick={closeDrawer}
            aria-hidden="true"
          />
          <aside className="glass-sidebar flex h-full w-[248px] animate-drawer-in flex-col border-r border-white/10 shadow-pop">
            <SidebarContent nav={nav} onNavigate={closeDrawer} onClose={closeDrawer} />
          </aside>
        </div>
      )}

      <div className={cx('flex min-h-full min-w-0 flex-col', sidebarVisible && SIDEBAR_WIDTH)}>
        <TopBar
          onToggleSidebar={() => {
            if (window.matchMedia('(min-width: 1024px)').matches) setSidebarVisible((value) => !value);
            else setDrawerOpen(true);
          }}
        />
        <DemoNotice demoMode={demoMode} />
        <main className="mx-auto w-full min-w-0 max-w-shell flex-1 px-4 pb-[calc(env(safe-area-inset-bottom,0px)+7.5rem)] pt-6 sm:px-6 sm:pb-10 lg:px-8 lg:pb-12">
          <div key={location.pathname} className="animate-view-in">
            <Outlet />
          </div>
        </main>
      </div>

      <MobileNav role={user?.role ?? 'guest'} nav={nav} />
      <span className="sr-only" aria-live="polite">
        Signed in as {user?.displayName}
      </span>
    </div>
  );
}

function SidebarContent({
  nav,
  onNavigate,
  onClose,
}: {
  nav: NavEntry[];
  onNavigate?: () => void;
  onClose?: () => void;
}) {
  const { user, signOut } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const activeChild = nav.some((entry) =>
    (entry.children ?? []).some((child) => location.pathname.startsWith(child.to)),
  );
  const [accessOpen, setAccessOpen] = useState(activeChild);

  useEffect(() => {
    if (activeChild) setAccessOpen(true);
  }, [activeChild]);

  return (
    <>
      <div className="flex h-[76px] shrink-0 items-center gap-1 px-4">
        <Link to="/" onClick={onNavigate} className="flex min-w-0 flex-1 items-center gap-2.5">
          <BrandMark className="h-9 w-8 shrink-0" />
          <span className="min-w-0">
            <span className="block truncate text-[13.5px] font-semibold leading-tight text-white">
              Mahfooz Homes
            </span>
            <span className="block truncate text-[10px] font-medium uppercase tracking-[0.14em] text-[#93a3b8]">
              Secure entrance
            </span>
          </span>
        </Link>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close navigation"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[#cfd9e6] transition hover:bg-white/10 hover:text-white active:bg-white/15"
          >
            <Icon name="close" className="h-5 w-5" />
          </button>
        )}
      </div>

      <nav className="scrollbar-thin flex-1 overflow-y-auto px-3 pb-4 pt-2">
        <ul className="space-y-1">
          {nav.map((entry) => {
            if (entry.children) {
              const isSectionActive = entry.children.some((child) =>
                location.pathname.startsWith(child.to),
              );
              return (
                <li key={entry.label}>
                  <button
                    type="button"
                    onClick={() => setAccessOpen((value) => !value)}
                    aria-expanded={accessOpen}
                    className={cx(
                      'nav-link w-full',
                      isSectionActive
                        ? 'nav-link-active'
                        : 'text-[#bfcbdb] hover:bg-white/[0.06] hover:text-white',
                    )}
                  >
                    <Icon name={entry.icon} className="h-[18px] w-[18px]" />
                    <span className="flex-1 text-left">{entry.label}</span>
                    <Icon
                      name="chevronDown"
                      className={cx(
                        'h-3.5 w-3.5 transition-transform',
                        accessOpen ? 'rotate-180' : '',
                        isSectionActive ? 'text-white/80' : 'text-[#93a3b8]',
                      )}
                    />
                  </button>
                  {accessOpen && (
                    <ul className="mb-1 mt-1 space-y-0.5 pl-3">
                      {entry.children.map((child) => {
                        const active = location.pathname.startsWith(child.to);
                        return (
                          <li key={child.to}>
                            <NavLink
                              to={child.to}
                              onClick={onNavigate}
                              className={cx(
                                'flex items-center gap-2.5 rounded-lg py-2 pl-4 pr-2.5 text-[12.5px] font-medium transition-colors',
                                active
                                  ? 'bg-white/[0.09] text-white'
                                  : 'text-[#aebccf] hover:bg-white/[0.05] hover:text-white',
                              )}
                            >
                              <span
                                className={cx(
                                  'h-1.5 w-1.5 rounded-full',
                                  active ? 'bg-brand-300' : 'bg-[#40506a]',
                                )}
                              />
                              <span className="truncate">{child.label}</span>
                            </NavLink>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            }

            const active = entry.to === '/' ? location.pathname === '/' : location.pathname.startsWith(entry.to ?? '');
            return (
              <li key={entry.label}>
                <NavLink
                  to={entry.to ?? '/'}
                  end={entry.to === '/'}
                  onClick={onNavigate}
                  className={cx(
                    'nav-link',
                    active
                      ? 'nav-link-active'
                      : 'text-[#bfcbdb] hover:bg-white/[0.06] hover:text-white',
                  )}
                >
                  <Icon name={entry.icon} className="h-[18px] w-[18px]" />
                  {entry.label}
                </NavLink>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="mt-auto border-t border-sidebar-line p-3">
        <div className="flex items-center gap-2.5 rounded-xl px-1.5 py-1.5">
          <Avatar name={user?.displayName ?? 'User'} size="sm" className="bg-brand-600/20 text-white ring-1 ring-white/15" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px] font-semibold text-white">{user?.displayName}</p>
            <p className="truncate text-[10.5px] text-[#aebccf]">
              {user?.role === 'owner' ? 'Owner' : user?.role === 'parent' ? 'Family' : user?.role === 'tenant' ? 'Tenant' : 'Guest'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void signOut().then(() => navigate('/login'))}
            className="rounded-lg p-2 text-[#aebccf] transition hover:bg-white/10 hover:text-white"
            aria-label="Sign out"
            title="Sign out"
          >
            <Icon name="logout" className="h-4 w-4" />
          </button>
        </div>
      </div>
    </>
  );
}

function TopBar({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const { user, signOut } = useAuth();
  const { devices, accessEvents } = useData();
  const location = useLocation();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const bellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current && !menuRef.current.contains(target)) setMenuOpen(false);
      if (bellRef.current && !bellRef.current.contains(target)) setBellOpen(false);
    };
    document.addEventListener('pointerdown', handler);
    return () => document.removeEventListener('pointerdown', handler);
  }, []);

  const online = devices.filter((device) => device.status === 'online').length;
  const recent = [...accessEvents].slice(0, 4);

  return (
    <header className="glass-bar sticky top-0 z-20 border-b">
      <div className="flex h-16 items-center gap-2 px-3 sm:gap-3 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label="Toggle navigation"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-navy-700 transition hover:bg-navy-50 active:bg-navy-100 lg:h-9 lg:w-9 lg:rounded-lg"
        >
          <Icon name="menu" className="h-5 w-5" />
        </button>

        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Link
            to="/"
            aria-label="Mahfooz Homes home"
            className="flex min-w-0 items-center gap-2 lg:hidden"
          >
            <BrandMark className="h-7 w-6 shrink-0" />
            <span className="truncate text-[14px] font-semibold tracking-tight text-navy-900">
              Mahfooz Homes
            </span>
          </Link>
          {location.pathname === '/' && (
            <p className="hidden truncate text-[17px] font-semibold tracking-tight text-navy-900 lg:block">
              Dashboard
            </p>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-3">
          <span
            className={cx(
              'hidden items-center gap-2 rounded-full border px-3 py-1.5 text-[11.5px] font-semibold transition-colors duration-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] sm:inline-flex',
              online > 0
                ? 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200'
                : devices.length > 0
                  ? 'border-coral-400/30 bg-coral-500/15 text-coral-300'
                  : 'border-white/10 bg-[#1b2536] text-navy-400',
            )}
            title="Live controller presence: a controller without a heartbeat for 75 seconds is reported offline"
            role="status"
          >
            <span className="relative inline-flex h-1.5 w-1.5 shrink-0 items-center justify-center">
              {online > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute inline-flex h-1.5 w-1.5 animate-dot-ping rounded-full bg-emerald-400"
                />
              )}
              <span
                aria-hidden="true"
                className={cx(
                  'relative inline-flex h-1.5 w-1.5 rounded-full',
                  online > 0
                    ? 'bg-emerald-300 shadow-[0_0_8px_rgba(110,231,183,0.9)]'
                    : devices.length > 0
                      ? 'bg-coral-400 shadow-[0_0_8px_rgba(251,113,133,0.7)]'
                      : 'bg-navy-400',
                )}
              />
            </span>
            <span className="mono text-[10.5px] uppercase tracking-[0.12em]">
              {online > 0 ? 'Link online' : devices.length > 0 ? 'Link lost' : 'No node'}
            </span>
            <span className="mono hidden text-[10px] text-navy-400 xl:inline">
              {String(online).padStart(2, '0')}/{String(devices.length).padStart(2, '0')}
            </span>
          </span>

          <div className="relative" ref={bellRef}>
            <IconButton
              icon="bell"
              label="Notifications"
              onClick={() => setBellOpen((value) => !value)}
              aria-expanded={bellOpen}
              className="relative text-navy-600 hover:bg-white/[0.08] hover:text-navy-900"
            />
            {recent.length > 0 && (
              <span className="pointer-events-none absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)] ring-2 ring-[#0a1018]" />
            )}
            {bellOpen && (
              <div className="glass-panel absolute right-0 mt-2 w-72 origin-top-right animate-pop-in overflow-hidden">
                <p className="border-b border-white/10 px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-navy-400">
                  Recent access
                </p>
                {recent.length === 0 ? (
                  <p className="px-4 py-6 text-center text-[12.5px] text-navy-400">No activity yet.</p>
                ) : (
                  <ul className="divide-y divide-white/[0.07]">
                    {recent.map((event) => (
                      <li key={event.eventId}>
                        <Link
                          to="/events"
                          onClick={() => setBellOpen(false)}
                          className="flex items-start gap-2.5 px-4 py-2.5 transition-colors hover:bg-white/[0.06]"
                        >
                          <span className="mt-0.5">
                            <Icon name="activity" className="h-4 w-4 text-brand-300" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[12.5px] font-medium text-navy-800">
                              {event.userName} · {event.entranceName}
                            </span>
                            <span className="block text-[11px] text-navy-400">
                              {relativeTime(event.timestamp)} · {event.result}
                            </span>
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
                <Link
                  to="/events"
                  onClick={() => setBellOpen(false)}
                  className="block border-t border-white/10 px-4 py-2.5 text-center text-[12px] font-semibold text-brand-300 transition-colors hover:bg-emerald-400/10"
                >
                  View all access logs
                </Link>
              </div>
            )}
          </div>

          <div className="relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setMenuOpen((value) => !value)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="flex items-center gap-2 rounded-full transition hover:opacity-90"
            >
              <Avatar name={user?.displayName ?? 'User'} size="sm" className="bg-emerald-400/15 text-emerald-200 ring-1 ring-emerald-300/25" />
              <span className="hidden text-[12.5px] font-medium text-navy-700 sm:block">
                {user?.displayName.split(' ')[0]}
              </span>
            </button>
            {menuOpen && (
              <div
                role="menu"
                className="glass-panel absolute right-0 mt-2 w-56 origin-top-right animate-pop-in overflow-hidden"
              >
                <div className="border-b border-white/10 px-4 py-3">
                  <p className="truncate text-[13px] font-semibold text-navy-900">{user?.displayName}</p>
                  <p className="truncate text-[11.5px] text-navy-400">{user?.email}</p>
                </div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    navigate('/settings');
                  }}
                  className="flex w-full items-center gap-2.5 px-4 py-2.5 text-left text-[13px] text-navy-700 transition-colors hover:bg-white/[0.06]"
                >
                  <Icon name="settings" className="h-4 w-4 text-navy-400" />
                  Account &amp; settings
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void signOut().then(() => navigate('/login'));
                  }}
                  className="flex w-full items-center gap-2.5 border-t border-white/10 px-4 py-2.5 text-left text-[13px] text-coral-300 transition-colors hover:bg-coral-500/10"
                >
                  <Icon name="logout" className="h-4 w-4" />
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}

function DemoNotice({ demoMode }: { demoMode: boolean }) {
  const { waiting, applyUpdate } = useServiceWorkerUpdate();
  if (waiting) {
    return (
      <div className="border-b border-indigo-400/30 bg-indigo-500/10">
        <div className="mx-auto flex max-w-shell flex-wrap items-center gap-3 px-4 py-2 text-[12.5px] text-indigo-300 sm:px-6 lg:px-8">
          <Icon name="info" className="h-4 w-4" />
          <span className="flex-1">A new version of the app is available.</span>
          <Button size="sm" variant="secondary" onClick={applyUpdate}>
            Reload to update
          </Button>
        </div>
      </div>
    );
  }
  if (!demoMode) return null;
  return (
    <div className="border-b border-copper-400/25 bg-copper-400/[0.08]">
      <div className="mx-auto flex max-w-shell flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-1.5 text-[12px] text-copper-300 sm:px-6 lg:px-8">
        <Badge tone="demo">Demo mode</Badge>
        <span className="flex-1">
          <span className="hidden sm:inline">
            Sample data only — no ESP32 controller or CCTV stream is connected, so nothing here moves real
            hardware.
          </span>
          <span className="sm:hidden">No controller or camera is connected.</span>
        </span>
        <Link to="/settings" className="font-semibold underline decoration-[#D9B451] underline-offset-2">
          Data source
        </Link>
      </div>
    </div>
  );
}

function MobileNav({
  role,
  nav,
}: {
  role: 'owner' | 'parent' | 'tenant' | 'guest';
  nav: NavEntry[];
}) {
  const flat: { to: string }[] = nav.flatMap((entry) =>
    entry.children ? entry.children : entry.to ? [{ to: entry.to }] : [],
  );
  const tenantLike = role === 'tenant' || role === 'guest';
  const targets: { to: string; label: string; icon: IconName }[] = tenantLike
    ? [
        { to: '/', label: 'Home', icon: 'home' },
        { to: '/cameras', label: 'Camera', icon: 'camera' },
        { to: '/events', label: 'History', icon: 'clock' },
        { to: '/settings', label: 'Profile', icon: 'user' },
      ]
    : [
        { to: '/', label: 'Home', icon: 'home' },
        { to: '/cameras', label: 'Camera', icon: 'camera' },
        { to: '/events', label: 'Logs', icon: 'clock' },
        { to: '/tenants', label: 'Users', icon: 'users' },
        { to: '/settings', label: 'Settings', icon: 'settings' },
      ];

  const available = targets.filter((target) =>
    flat.some((entry) => entry.to === target.to),
  );

  return (
    <nav
      className="app-mobile-nav fixed inset-x-0 bottom-0 z-40 px-3 lg:hidden"
      aria-label="Primary navigation"
    >
      <ul className="glass-bar mx-auto flex max-w-md items-stretch justify-around gap-0.5 rounded-2xl border p-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+0.375rem)] shadow-pop">
        {available.map((item) => (
          <li key={item.to} className="flex-1">
            <NavLink
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) =>
                cx(
                  'group relative flex flex-col items-center gap-1 rounded-xl px-1 py-1.5 text-[10.5px] font-medium transition-all duration-200',
                  isActive ? 'text-emerald-200' : 'text-navy-400 hover:text-navy-700',
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span
                    className={cx(
                      'relative inline-flex h-8 w-8 items-center justify-center rounded-lg transition-transform duration-200 ease-spring',
                      isActive
                        ? 'scale-[1.06] border border-emerald-300/30 bg-emerald-400/15 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_6px_16px_-8px_rgba(16,185,129,0.9)]'
                        : 'group-active:scale-95',
                    )}
                  >
                    <Icon name={item.icon} className="h-[18px] w-[18px]" />
                  </span>
                  <span className="truncate">{item.label}</span>
                  <span
                    aria-hidden="true"
                    className={cx(
                      'absolute -bottom-0.5 h-1 w-1 rounded-full bg-emerald-300 transition-all duration-200',
                      isActive ? 'opacity-100 shadow-[0_0_8px_rgba(110,231,183,0.9)]' : 'scale-0 opacity-0',
                    )}
                  />
                </>
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function useCan(permission: Permission): boolean {
  const { user } = useAuth();
  return can(user, permission);
}
