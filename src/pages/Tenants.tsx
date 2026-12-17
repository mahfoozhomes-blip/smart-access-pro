import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icon';
import {
  ActionMenu,
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Field,
  IconTile,
  Input,
  Modal,
  ScreenHeader,
  Select,
  Toggle,
  useToast,
} from '../components/ui';
import { SelectAllCheckbox } from '../components/SelectAllCheckbox';
import { hasTenantAccessEnded } from '../lib/access';
import { createId } from '../lib/events';
import { formatDate, toDateInput } from '../lib/format';
import { ROLES, ROLE_LABELS, ROLE_SHORT } from '../lib/permissions';
import { visibleCameras } from '../lib/scope';
import type { AccessMethod, AppUser, Role, Tenant, TenantStatus } from '../lib/types';
import { useAuth, useData } from '../state/AppProvider';

type View = { kind: 'list' } | { kind: 'edit'; uid: string };

/** A person or tenancy whose access can be revoked or restored. */
type AccessTarget = { kind: 'user' | 'tenant'; id: string; name: string };

const METHOD_LABELS: Record<AccessMethod, string> = {
  remote: 'Remote unlock',
  rfid: 'RFID',
  fingerprint: 'Fingerprint',
  proximity: 'Bluetooth proximity',
};

/**
 * One row per person. A tenancy created from "Add user" has no auth profile
 * until the invitation is claimed, so it is listed on its own instead of
 * disappearing from the Users screen.
 */
type DirectoryEntry =
  | { key: string; kind: 'account'; name: string; email: string; account: AppUser; tenant: Tenant | null }
  | { key: string; kind: 'tenancy'; name: string; email: string; tenant: Tenant };

export function Tenants() {
  const data = useData();
  const { demoMode, user: currentUser } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [formOpen, setFormOpen] = useState(params.get('new') === '1');
  const [editingTenant, setEditingTenant] = useState<Tenant | null>(null);
  const [accessTarget, setAccessTarget] = useState<AccessTarget | null>(null);
  const [deleting, setDeleting] = useState<Tenant | null>(null);
  const [userDeleting, setUserDeleting] = useState<AppUser | null>(null);
  const [userDeleteBusy, setUserDeleteBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  // `?tenancies=active` deep-links the filtered view opened from the summary
  // badge, so the state survives a refresh and can be shared.
  const [tenancyOnly, setTenancyOnly] = useState(params.get('tenancies') === 'active');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteBusy, setBulkDeleteBusy] = useState(false);

  const activeTenancyIds = useMemo(
    () =>
      new Set(
        data.tenants
          .filter((tenant) => tenant.status === 'active' && !hasTenantAccessEnded(tenant))
          .map((tenant) => tenant.tenantId),
      ),
    [data.tenants],
  );

  const directory = useMemo<DirectoryEntry[]>(() => {
    const term = query.trim().toLowerCase();
    const linkedTenantIds = new Set(
      data.users.filter((account): account is AppUser & { tenantId: string } => Boolean(account.tenantId))
        .map((account) => account.tenantId),
    );
    const entries: DirectoryEntry[] = [];

    for (const account of data.users) {
      const tenant = data.tenants.find((item) => item.tenantId === account.tenantId) ?? null;
      if (tenancyOnly && (!tenant || !activeTenancyIds.has(tenant.tenantId))) continue;
      if (term && !`${account.displayName} ${account.email}`.toLowerCase().includes(term)) continue;
      entries.push({
        key: `account:${account.uid}`,
        kind: 'account',
        name: account.displayName,
        email: account.email,
        account,
        tenant,
      });
    }

    for (const tenant of data.tenants) {
      if (linkedTenantIds.has(tenant.tenantId)) continue;
      if (tenancyOnly && !activeTenancyIds.has(tenant.tenantId)) continue;
      if (term && !`${tenant.fullName} ${tenant.email}`.toLowerCase().includes(term)) continue;
      entries.push({
        key: `tenancy:${tenant.tenantId}`,
        kind: 'tenancy',
        name: tenant.fullName,
        email: tenant.email,
        tenant,
      });
    }

    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }, [activeTenancyIds, data.tenants, data.users, query, tenancyOnly]);

  // The owner and the signed-in account cannot be deleted through the existing
  // handlers, so they are not offered for a bulk delete either.
  const selectableEntries = useMemo(
    () =>
      directory.filter(
        (entry) =>
          entry.kind === 'tenancy' ||
          (entry.account.uid !== currentUser?.uid && entry.account.role !== 'owner'),
      ),
    [currentUser?.uid, directory],
  );
  const selectedEntries = useMemo(
    () => selectableEntries.filter((entry) => selectedKeys.has(entry.key)),
    [selectableEntries, selectedKeys],
  );
  const allSelected = selectableEntries.length > 0 && selectedEntries.length === selectableEntries.length;
  const someSelected = selectedEntries.length > 0 && !allSelected;

  // A filter change defines a new working set, so a selection from the previous
  // view must not survive and delete hidden rows.
  useEffect(() => {
    setSelectedKeys(new Set());
    setBulkDeleteOpen(false);
  }, [query, tenancyOnly]);

  const toggleSelected = (key: string) => {
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllSelected = () => {
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      const everySelected =
        selectableEntries.length > 0 && selectableEntries.every((entry) => next.has(entry.key));
      if (everySelected) {
        for (const entry of selectableEntries) next.delete(entry.key);
      } else {
        for (const entry of selectableEntries) next.add(entry.key);
      }
      return next;
    });
  };

  const toggleTenancyFilter = () => {
    const next = !tenancyOnly;
    setTenancyOnly(next);
    setView({ kind: 'list' });
    navigate(next ? '/tenants?tenancies=active' : '/tenants', { replace: true });
  };

  const selectedUser = view.kind === 'edit' ? data.users.find((user) => user.uid === view.uid) ?? null : null;
  const deletingAccount = deleting
    ? data.users.find((account) => account.tenantId === deleting.tenantId) ?? null
    : null;

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      const name = deleting.fullName;
      await data.removeTenant(deleting.tenantId);
      toast.success(
        deletingAccount ? 'Tenancy deleted' : 'User deleted',
        deletingAccount
          ? `${name} was unlinked and downgraded to Guest; active share links were revoked, and their enrolled cards and fingerprints were deleted.`
          : `${name} was removed from Users and Tenants; active share keys were revoked, and their enrolled cards and fingerprints were deleted.`,
      );
      setDeleting(null);
    } catch (err) {
      toast.error('Could not remove tenant', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  // One action switches the account, tenancy, share keys and enrolled
  // credentials together, so a revoked person cannot unlock through any route
  // and a restored one works again immediately.
  const changeAccess = async (target: AccessTarget, enabled: boolean) => {
    setBusy(true);
    try {
      if (target.kind === 'user') await data.setUserAccess(target.id, enabled);
      else await data.setTenantAccess(target.id, enabled);
      toast.success(
        enabled ? 'Access restored' : 'Access revoked',
        enabled
          ? `${target.name} can unlock again and their active share keys were re-enabled.`
          : `${target.name} can no longer unlock. Their profile, tenancy and share keys are kept — access is only suspended.`,
      );
      setAccessTarget(null);
    } catch (err) {
      toast.error(
        enabled ? 'Could not restore access' : 'Could not revoke access',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setBusy(false);
    }
  };

  // Restoring someone whose configured period has ended means extending the
  // end date, not flipping a switch the backend would immediately reverse. The
  // edit form opens on the same person so the new date is saved in place, and
  // their untouched credentials work again as soon as it is valid.
  const extendTenant = (tenant: Tenant) => {
    setEditingTenant(tenant);
    setFormOpen(true);
    toast.info(
      'Extend the access period',
      tenant.status === 'disabled'
        ? `${tenant.fullName}'s end date has passed and access is disabled. Save a new end date with Status set to Active to restore Remote, RFID and Fingerprint access.`
        : `${tenant.fullName}'s end date has passed. Save a new end date to restore Remote, RFID and Fingerprint access.`,
    );
  };

  const restoreTenant = (tenant: Tenant) => {
    if (hasTenantAccessEnded(tenant)) extendTenant(tenant);
    else void changeAccess({ kind: 'tenant', id: tenant.tenantId, name: tenant.fullName }, true);
  };

  const restoreAccount = (account: AppUser) => {
    const tenant = account.tenantId
      ? data.tenants.find((item) => item.tenantId === account.tenantId) ?? null
      : null;
    if (tenant && hasTenantAccessEnded(tenant)) extendTenant(tenant);
    else void changeAccess({ kind: 'user', id: account.uid, name: account.displayName }, true);
  };

  // One method at a time: blocking RFID must not touch Remote Unlock or the
  // fingerprint templates, and restoring it must bring the same cards back.
  const changeMethod = async (account: AppUser, method: AccessMethod, enabled: boolean) => {
    setBusy(true);
    try {
      await data.setUserMethodAccess(account.uid, method, enabled);
      const label = METHOD_LABELS[method];
      toast.success(
        enabled ? `${label} access restored` : `${label} access revoked`,
        enabled
          ? `${account.displayName} can use ${label.toLowerCase()} again immediately.`
          : `${account.displayName} can no longer use ${label.toLowerCase()}. Their profile and other methods are unchanged.`,
      );
    } catch (err) {
      toast.error(
        enabled ? `Could not restore ${METHOD_LABELS[method]}` : `Could not revoke ${METHOD_LABELS[method]}`,
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setBusy(false);
    }
  };

  // The same per-method control for someone created with "Add user": they have
  // a tenancy before they claim a sign-in account, so their credentials and
  // remote permission must still be manageable from Users.
  const changeTenantMethod = async (
    tenant: Tenant,
    method: AccessMethod,
    enabled: boolean,
  ) => {
    setBusy(true);
    try {
      await data.setTenantMethodAccess(tenant.tenantId, method, enabled);
      const label = METHOD_LABELS[method];
      toast.success(
        enabled ? `${label} access restored` : `${label} access revoked`,
        enabled
          ? `${tenant.fullName} can use ${label.toLowerCase()} again immediately.`
          : `${tenant.fullName} can no longer use ${label.toLowerCase()}. Their profile and other methods are unchanged.`,
      );
    } catch (err) {
      toast.error(
        enabled ? `Could not restore ${METHOD_LABELS[method]}` : `Could not revoke ${METHOD_LABELS[method]}`,
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setBusy(false);
    }
  };

  const removeUser = async () => {
    if (!userDeleting || userDeleteBusy) return;
    setUserDeleteBusy(true);
    try {
      const name = userDeleting.displayName;
      await data.deleteUser(userDeleting.uid);
      toast.success(
        'User deleted',
        `${name} was removed from Users and Tenants; their share keys, RFID cards, fingerprints and Bluetooth proximity devices were deleted.`,
      );
      setUserDeleting(null);
    } catch (err) {
      toast.error('Could not delete user', err instanceof Error ? err.message : undefined);
    } finally {
      setUserDeleteBusy(false);
    }
  };

  // Bulk delete reuses the existing per-entry services: an account goes through
  // deleteUser, a tenancy-only entry through removeTenant. Nothing is skipped
  // silently; entries that fail stay selected so they can be retried.
  const bulkDelete = async () => {
    if (selectedEntries.length === 0 || bulkDeleteBusy) return;
    setBulkDeleteBusy(true);
    const targets = selectedEntries;
    const failed = new Set<string>();
    let lastMessage: string | undefined;
    try {
      for (const entry of targets) {
        try {
          if (entry.kind === 'tenancy') await data.removeTenant(entry.tenant.tenantId);
          else await data.deleteUser(entry.account.uid);
        } catch (err) {
          failed.add(entry.key);
          lastMessage = err instanceof Error ? err.message : undefined;
        }
      }
      const deleted = targets.length - failed.size;
      setSelectedKeys(failed);
      setBulkDeleteOpen(false);
      if (failed.size === 0) {
        toast.success(
          'Selected users deleted',
          `${deleted} ${deleted === 1 ? 'entry was' : 'entries were'} removed; active share keys were revoked and linked RFID cards, fingerprints and Bluetooth proximity devices were deleted. Access logs are kept.`,
        );
      } else {
        toast.error(
          'Some users were not deleted',
          `${deleted} of ${targets.length} entries were removed.${lastMessage ? ` ${lastMessage}` : ''}`,
        );
      }
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  if (selectedUser) {
    return (
      <EditUserScreen
        user={selectedUser}
        onBack={() => setView({ kind: 'list' })}
        onShare={() => {
          const tenant = data.tenants.find((item) => item.tenantId === selectedUser.tenantId);
          navigate(
            tenant
              ? `/invitations?tenant=${tenant.tenantId}`
              : `/invitations?tenant=user:${selectedUser.uid}`,
          );
        }}
      />
    );
  }

  return (
    <div>
      <ScreenHeader
        title="Users"
        back={() => navigate('/')}
        subtitle="Accounts, roles and the entrance each person may use. Permissions are enforced by the backend."
        actions={
          <>
            <Button variant="secondary" icon="whatsapp" onClick={() => navigate('/invitations')}>
              <span className="hidden sm:inline">Share key</span>
            </Button>
            <Button icon="plus" onClick={() => setFormOpen(true)}>
              Add user
            </Button>
          </>
        }
      />

      <div className="mx-auto max-w-[900px]">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Badge tone="brand">{data.users.length} accounts</Badge>
          <button
            type="button"
            onClick={toggleTenancyFilter}
            aria-pressed={tenancyOnly}
            title={
              tenancyOnly
                ? 'Show every account again'
                : 'Filter this list to accounts with an active tenancy'
            }
            className={`group rounded-full transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/50 ${
              tenancyOnly
                ? 'ring-1 ring-emerald-300/60'
                : 'hover:brightness-110 active:scale-[0.98]'
            }`}
          >
            <Badge tone="success" dot>
              {activeTenancyIds.size} active tenanc{activeTenancyIds.size === 1 ? 'y' : 'ies'}
              <Icon
                name={tenancyOnly ? 'close' : 'chevronRight'}
                className="h-3 w-3 opacity-70 transition group-hover:opacity-100"
              />
            </Badge>
          </button>
          {tenancyOnly && (
            <button
              type="button"
              onClick={toggleTenancyFilter}
              className="rounded-full border border-white/10 px-2.5 py-1 text-[10.5px] font-medium text-navy-400 transition hover:border-emerald-300/30 hover:text-brand-300"
            >
              Show all accounts
            </button>
          )}
          {demoMode && <Badge tone="demo">Demo data</Badge>}
          <div className="relative ml-auto w-full sm:w-64">
            <Icon
              name="search"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy-300"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search name or email…"
              aria-label="Search users"
              className="h-10 pl-9"
            />
          </div>
        </div>

        <Card>
          {directory.length === 0 ? (
            <div className="px-5 py-12 text-center">
              <p className="text-[13px] text-navy-500">
                {tenancyOnly && !query.trim()
                  ? 'No person currently holds an active tenancy.'
                  : query.trim()
                    ? 'No users match that search.'
                    : 'No users yet.'}
              </p>
              {!query.trim() && !tenancyOnly && (
                <Button icon="plus" size="sm" className="mt-3" onClick={() => setFormOpen(true)}>
                  Add the first user
                </Button>
              )}
            </div>
          ) : (
            <>
              {selectableEntries.length > 0 && (
                <div className="flex flex-wrap items-center gap-3 border-b border-white/[0.07] bg-[#192234] px-4 py-2.5 sm:px-5">
                  <SelectAllCheckbox
                    checked={allSelected}
                    indeterminate={someSelected}
                    onChange={toggleAllSelected}
                    label="Select all users"
                  />
                  <span className="text-[12px] font-medium text-navy-600">Select all</span>
                  <span className="mono text-[10.5px] uppercase tracking-[0.1em] text-navy-400">
                    {selectableEntries.length} deletable
                  </span>
                  <div className="ml-auto flex items-center gap-2">
                    {selectedEntries.length > 0 && (
                      <span className="text-[11.5px] font-medium text-navy-500">
                        {selectedEntries.length} selected
                      </span>
                    )}
                    <Button
                      variant="danger"
                      size="sm"
                      icon="trash"
                      disabled={selectedEntries.length === 0 || bulkDeleteBusy}
                      onClick={() => setBulkDeleteOpen(true)}
                    >
                      Delete{selectedEntries.length > 0 ? ` (${selectedEntries.length})` : ''}
                    </Button>
                  </div>
                </div>
              )}
              <ul className="divide-y divide-white/[0.07]">
                {directory.map((entry) => {
                if (entry.kind === 'tenancy') {
                  const { tenant } = entry;
                  const entrance = data.entrances.find((item) => item.entranceId === tenant.entranceId);
                  const linkedIds = new Set(
                    data.users
                      .filter((account) => account.tenantId === tenant.tenantId)
                      .map((account) => account.uid),
                  );
                  linkedIds.add(tenant.tenantId);
                  const tenantCards = data.rfidCards.filter(
                    (card) => card.assignedUserId && linkedIds.has(card.assignedUserId),
                  );
                  const tenantFingerprints = data.fingerprintRecords.filter(
                    (record) => record.assignedUserId && linkedIds.has(record.assignedUserId),
                  );
                  const tenantProximity = data.proximityCredentials.filter(
                    (record) => record.assignedUserId && linkedIds.has(record.assignedUserId),
                  );
                  const tenantWindowEnded = hasTenantAccessEnded(tenant);
                  const tenantActive = tenant.status === 'active' && !tenantWindowEnded;
                  const remoteAllowed = tenantActive && tenant.permissions.remoteUnlock;
                  const rfidAllowed = tenantActive && tenantCards.some((card) => card.enabled);
                  const fingerprintAllowed =
                    tenantActive && tenantFingerprints.some((record) => record.enabled);
                  const proximityAllowed =
                    tenantActive && tenantProximity.some((record) => record.enabled);
                  const methodsLocked = busy || !tenantActive;
                  return (
                    <li key={entry.key} className="px-4 py-3 sm:px-5">
                      <div className="flex min-w-0 items-start gap-3">
                        <input
                          type="checkbox"
                          checked={selectedKeys.has(entry.key)}
                          onChange={() => toggleSelected(entry.key)}
                          aria-label={`Select ${tenant.fullName}`}
                          className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-navy-300 accent-brand-600"
                        />
                        <Avatar
                          name={tenant.fullName}
                          size="md"
                          className="mt-0.5 shrink-0 bg-amber-400/10 text-amber-200"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="min-w-0 text-[13.5px] font-semibold leading-snug text-navy-900 [overflow-wrap:anywhere]">
                              {tenant.fullName}
                            </p>
                            <span className="rounded-full border border-white/10 bg-white/[0.06] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-navy-400">
                              No account yet
                            </span>
                            <Badge tone="warning">{ROLE_SHORT[tenant.role ?? 'tenant']}</Badge>
                            <Badge tone={tenantActive ? 'success' : 'danger'}>
                              {tenantActive
                                ? 'Active'
                                : tenantWindowEnded || tenant.status === 'expired'
                                  ? 'Expired'
                                  : 'Revoked'}
                            </Badge>
                          </div>
                          <p className="mt-0.5 text-[11.5px] text-navy-400 [overflow-wrap:anywhere]">
                            {tenant.email || 'Share a key so they can sign in and claim this tenancy'}
                          </p>
                          <p className="mt-0.5 text-[10.5px] text-navy-400 lg:hidden">
                            {entrance?.name ?? 'No entrance'} · {tenant.floorName} · until{' '}
                            {formatDate(tenant.validUntil)}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            <MethodPill
                              label="Remote"
                              icon="unlock"
                              active={remoteAllowed}
                              disabled={methodsLocked}
                              onToggle={() => void changeTenantMethod(tenant, 'remote', !remoteAllowed)}
                            />
                            <MethodPill
                              label="RFID"
                              icon="card"
                              active={rfidAllowed}
                              enrolled={tenantCards.length > 0}
                              disabled={methodsLocked}
                              onToggle={() => void changeTenantMethod(tenant, 'rfid', !rfidAllowed)}
                            />
                            <MethodPill
                              label="Fingerprint"
                              icon="fingerprint"
                              active={fingerprintAllowed}
                              enrolled={tenantFingerprints.length > 0}
                              disabled={methodsLocked}
                              onToggle={() =>
                                void changeTenantMethod(tenant, 'fingerprint', !fingerprintAllowed)
                              }
                            />
                            <MethodPill
                              label="Bluetooth Proximity"
                              icon="wifi"
                              active={proximityAllowed}
                              enrolled={tenantProximity.length > 0}
                              emptyLabel="Not Registered"
                              disabled={methodsLocked}
                              onToggle={() =>
                                void changeTenantMethod(tenant, 'proximity', !proximityAllowed)
                              }
                            />
                          </div>
                        </div>
                        <div className="hidden shrink-0 flex-col items-end gap-0.5 lg:flex">
                          <p className="max-w-[14rem] truncate text-[11.5px] text-navy-600">
                            {entrance?.name ?? 'No entrance'}
                          </p>
                          <p className="max-w-[14rem] truncate text-[10.5px] text-navy-400">
                            {tenant.floorName} · until {formatDate(tenant.validUntil)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-start gap-1.5">
                          <Button
                            size="sm"
                            variant={tenantActive ? 'ghost' : 'secondary'}
                            icon={tenantActive ? 'lock' : 'unlock'}
                            className="hidden sm:inline-flex"
                            disabled={busy}
                        onClick={() =>
                          tenantActive
                            ? setAccessTarget({
                                kind: 'tenant',
                                id: tenant.tenantId,
                                name: tenant.fullName,
                              })
                            : restoreTenant(tenant)
                        }
                          >
                            {tenantActive ? 'Revoke access' : 'Restore access'}
                          </Button>
                          <ActionMenu
                            label={`Actions for ${tenant.fullName}`}
                        items={[
                          {
                            label: 'Edit tenancy',
                            icon: 'edit',
                            onSelect: () => {
                              setEditingTenant(tenant);
                              setFormOpen(true);
                            },
                          },
                          {
                            label: 'Share key',
                            icon: 'link',
                            onSelect: () => navigate(`/invitations?tenant=${tenant.tenantId}`),
                          },
                          {
                            label: 'View access logs',
                            icon: 'activity',
                            onSelect: () => navigate(`/events?q=${encodeURIComponent(tenant.fullName)}`),
                          },
                          ...(!tenantActive
                            ? [
                                {
                                  label: 'Restore access',
                                  icon: 'unlock' as const,
                                  onSelect: () => restoreTenant(tenant),
                                },
                              ]
                            : [
                                {
                                  label: 'Revoke access',
                                  icon: 'lock' as const,
                                  onSelect: () =>
                                    setAccessTarget({
                                      kind: 'tenant',
                                      id: tenant.tenantId,
                                      name: tenant.fullName,
                                    }),
                                },
                              ]),
                          {
                            label: 'Delete user',
                            icon: 'trash',
                            tone: 'danger',
                            onSelect: () => setDeleting(tenant),
                          },
                            ]}
                          />
                        </div>
                      </div>
                    </li>
                  );
                }

                const { account, tenant } = entry;
                // The role chosen in "Add user" is saved on the tenancy, which
                // exists before the sign-in profile; a profile row created by the
                // sign-in trigger still holds the database default. Prefer the
                // saved tenancy role so the badge matches Access Logs.
                const displayRole = tenant?.role ?? account.role;
                const entrance = data.entrances.find(
                  (item) => item.entranceId === (tenant?.entranceId ?? account.entranceIds[0]),
                );
                const entranceLabel = account.entranceIds.includes('*')
                  ? 'All entrances'
                  : entrance?.name ?? 'No entrance';
                const isSelf = currentUser?.uid === account.uid;
                // A person counts as revoked when either their account or their
                // tenancy is off; the two are changed together so the visible
                // badge always matches what both the backend and the UI enforce.
                // An ended access window blocks every method too, even before the
                // tenancy's status is rewritten to Expired.
                const accessPeriodEnded = Boolean(
                  tenant && (tenant.status === 'expired' || hasTenantAccessEnded(tenant)),
                );
                const accessRevoked =
                  account.status !== 'active' ||
                  Boolean(tenant && tenant.status !== 'active') ||
                  accessPeriodEnded;
                const remoteActive =
                  account.remoteUnlockEnabled ||
                  account.extraPermissions.includes('device.remoteUnlock') ||
                  Boolean(tenant?.permissions.remoteUnlock);
                // Credentials may be linked to the account or to its tenancy;
                // both describe this person, so the method pills must see both.
                const subjectIds = new Set([account.uid]);
                if (tenant) subjectIds.add(tenant.tenantId);
                const cards = data.rfidCards.filter(
                  (card) => card.assignedUserId && subjectIds.has(card.assignedUserId),
                );
                const fingerprints = data.fingerprintRecords.filter(
                  (record) => record.assignedUserId && subjectIds.has(record.assignedUserId),
                );
                const proximities = data.proximityCredentials.filter(
                  (record) => record.assignedUserId && subjectIds.has(record.assignedUserId),
                );
                const remoteAllowed = remoteActive && !accessRevoked;
                const rfidEnrolled = cards.length > 0;
                const fingerprintEnrolled = fingerprints.length > 0;
                const proximityEnrolled = proximities.length > 0;
                const rfidAllowed = !accessRevoked && cards.some((card) => card.enabled);
                const fingerprintAllowed =
                  !accessRevoked && fingerprints.some((record) => record.enabled);
                const proximityAllowed =
                  !accessRevoked && proximities.some((record) => record.enabled);
                const methodsLocked = busy || isSelf || account.role === 'owner' || accessRevoked;
                const canDeleteEntry = !isSelf && account.role !== 'owner';
                return (
                  <li key={entry.key} className="px-4 py-3 sm:px-5">
                    <div className="flex min-w-0 items-start gap-3">
                      {canDeleteEntry ? (
                        <input
                          type="checkbox"
                          checked={selectedKeys.has(entry.key)}
                          onChange={() => toggleSelected(entry.key)}
                          aria-label={`Select ${account.displayName}`}
                          className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-navy-300 accent-brand-600"
                        />
                      ) : (
                        <span aria-hidden="true" className="mt-1 h-4 w-4 shrink-0" />
                      )}
                      <Avatar
                        name={account.displayName}
                        size="md"
                        className="mt-0.5 shrink-0 bg-emerald-400/10 text-brand-300"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="min-w-0 text-[13.5px] font-semibold leading-snug text-navy-900 [overflow-wrap:anywhere]">
                            {account.displayName}
                          </p>
                          <Badge tone={displayRole === 'owner' ? 'brand' : 'neutral'}>
                            {ROLE_SHORT[displayRole]}
                          </Badge>
                          <Badge tone={accessRevoked ? 'danger' : 'success'}>
                            {accessRevoked ? (accessPeriodEnded ? 'Expired' : 'Revoked') : 'Active'}
                          </Badge>
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-navy-400 [overflow-wrap:anywhere]">
                          {account.email}
                        </p>
                        <p className="mt-0.5 text-[10.5px] text-navy-400 lg:hidden">
                          {entranceLabel}
                          {tenant ? ` · ${tenant.floorName} · until ${formatDate(tenant.validUntil)}` : ''}
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          <MethodPill
                            label="Remote"
                            icon="unlock"
                            active={remoteAllowed}
                            disabled={methodsLocked}
                            onToggle={() => void changeMethod(account, 'remote', !remoteAllowed)}
                          />
                          <MethodPill
                            label="RFID"
                            icon="card"
                            active={rfidAllowed}
                            enrolled={rfidEnrolled}
                            disabled={methodsLocked}
                            onToggle={() => void changeMethod(account, 'rfid', !rfidAllowed)}
                          />
                          <MethodPill
                            label="Fingerprint"
                            icon="fingerprint"
                            active={fingerprintAllowed}
                            enrolled={fingerprintEnrolled}
                            disabled={methodsLocked}
                            onToggle={() =>
                              void changeMethod(account, 'fingerprint', !fingerprintAllowed)
                            }
                          />
                          <MethodPill
                            label="Bluetooth Proximity"
                            icon="wifi"
                            active={proximityAllowed}
                            enrolled={proximityEnrolled}
                            emptyLabel="Not Registered"
                            disabled={methodsLocked}
                            onToggle={() =>
                              void changeMethod(account, 'proximity', !proximityAllowed)
                            }
                          />
                        </div>
                      </div>
                      <div className="hidden shrink-0 flex-col items-end gap-0.5 lg:flex">
                        <p className="max-w-[14rem] truncate text-[11.5px] text-navy-600">{entranceLabel}</p>
                        <p className="max-w-[14rem] truncate text-[10.5px] text-navy-400">
                          {tenant ? `${tenant.floorName} · until ${formatDate(tenant.validUntil)}` : ROLE_LABELS[account.role]}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-start gap-1.5">
                        {!isSelf && account.role !== 'owner' && (
                          <Button
                            size="sm"
                            variant={accessRevoked ? 'secondary' : 'ghost'}
                            icon={accessRevoked ? 'unlock' : 'lock'}
                            className="hidden sm:inline-flex"
                            disabled={busy}
                            onClick={() =>
                              accessRevoked
                                ? restoreAccount(account)
                                : setAccessTarget({
                                    kind: 'user',
                                    id: account.uid,
                                    name: account.displayName,
                                  })
                            }
                          >
                            {accessRevoked ? 'Restore access' : 'Revoke access'}
                          </Button>
                        )}
                        <ActionMenu
                          label={`Actions for ${account.displayName}`}
                          items={[
                        {
                          label: 'Edit user',
                          icon: 'edit',
                          onSelect: () => setView({ kind: 'edit', uid: account.uid }),
                        },
                        {
                          label: 'Share key',
                          icon: 'link',
                          onSelect: () =>
                            navigate(
                              tenant
                                ? `/invitations?tenant=${tenant.tenantId}`
                                : `/invitations?tenant=user:${account.uid}`,
                            ),
                        },
                        {
                          label: 'View access logs',
                          icon: 'activity',
                          onSelect: () => navigate(`/events?q=${encodeURIComponent(account.displayName)}`),
                        },
                        ...(tenant
                          ? [
                              {
                                label: 'Edit tenancy',
                                icon: 'home' as const,
                                onSelect: () => {
                                  setEditingTenant(tenant);
                                  setFormOpen(true);
                                },
                              },
                              {
                                label: 'Delete tenancy (keep account)',
                                icon: 'home' as const,
                                tone: 'danger' as const,
                                onSelect: () => setDeleting(tenant),
                              },
                            ]
                          : []),
                        ...(isSelf || account.role === 'owner'
                          ? []
                          : [
                              accessRevoked
                                ? {
                                    label: 'Restore access',
                                    icon: 'unlock' as const,
                                    onSelect: () => restoreAccount(account),
                                  }
                                : {
                                    label: 'Revoke access',
                                    icon: 'lock' as const,
                                    onSelect: () =>
                                      setAccessTarget({
                                        kind: 'user',
                                        id: account.uid,
                                        name: account.displayName,
                                      }),
                                  },
                              {
                                label: 'Delete user permanently',
                                icon: 'trash' as const,
                                tone: 'danger' as const,
                                onSelect: () => setUserDeleting(account),
                              },
                            ]),
                          ]}
                        />
                      </div>
                    </div>
                  </li>
                );
              })}
              </ul>
            </>
          )}
        </Card>

        <p className="mt-3 text-[11px] leading-relaxed text-navy-400">
          Category rules are fixed per role and mirrored in Cloud Functions and Firestore rules. Per-user
          camera and remote-unlock permissions are stored on the account, and a tenant can only reach the
          entrance assigned to them.
        </p>
      </div>

      <TenantForm
        open={formOpen}
        tenant={editingTenant}
        onClose={() => {
          setFormOpen(false);
          setEditingTenant(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(accessTarget)}
        title="Revoke unlock access?"
        description={
          accessTarget
            ? `${accessTarget.name} will be blocked from unlocking immediately. Their active share keys, RFID cards and fingerprints are suspended and the tenancy is disabled — the profile, tenancy and links are kept, so Restore access brings everything back.`
            : undefined
        }
        confirmLabel="Revoke access"
        tone="danger"
        busy={busy}
        onConfirm={() => {
          if (accessTarget) void changeAccess(accessTarget, false);
        }}
        onCancel={() => setAccessTarget(null)}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        title={deletingAccount ? 'Delete tenancy (account kept)?' : 'Delete user?'}
        description={
          deletingAccount
            ? `${deleting?.fullName ?? ''} will be removed from the tenancy list. Their account stays in Users as a Guest, active share links are revoked, and RFID cards or fingerprints assigned to them are disabled. Access logs are kept.`
            : `${deleting?.fullName ?? ''} will be removed from Users and Tenants. Their active share keys are revoked and any linked RFID cards or fingerprints are disabled. Access logs are kept.`
        }
        confirmLabel={deletingAccount ? 'Delete tenancy' : 'Delete user'}
        tone="danger"
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={() => setDeleting(null)}
      />
      <ConfirmDialog
        open={bulkDeleteOpen}
        title={`Delete ${selectedEntries.length} selected ${selectedEntries.length === 1 ? 'entry' : 'entries'}?`}
        description="Selected accounts are deleted permanently; tenancy-only entries are removed from Users and Tenants. Active share keys are revoked and linked RFID cards, fingerprints and Bluetooth proximity devices are deleted. Access logs are kept. This cannot be undone."
        confirmLabel={bulkDeleteBusy ? 'Deleting…' : 'Delete selected'}
        tone="danger"
        busy={bulkDeleteBusy}
        onConfirm={() => void bulkDelete()}
        onCancel={() => setBulkDeleteOpen(false)}
        onClose={() => setBulkDeleteOpen(false)}
      />
      <ConfirmDialog
        open={Boolean(userDeleting)}
        title="Delete user permanently?"
        description={`${userDeleting?.displayName ?? 'This user'} will be removed from Users and Tenants, their active share keys will be revoked, linked RFID cards, fingerprints and Bluetooth proximity devices removed, and the profile record deleted. This cannot be undone. Access logs are kept.`}
        confirmLabel={userDeleteBusy ? 'Deleting…' : 'Delete user permanently'}
        tone="danger"
        busy={userDeleteBusy}
        onConfirm={() => void removeUser()}
        onCancel={() => setUserDeleting(null)}
        onClose={() => setUserDeleting(null)}
      />
    </div>
  );
}

/* ---------------------------------------------------------------- edit user */

function EditUserScreen({
  user,
  onBack,
  onShare,
}: {
  user: AppUser;
  onBack: () => void;
  onShare: () => void;
}) {
  const data = useData();
  const { user: currentUser } = useAuth();
  const toast = useToast();

  const tenant = data.tenants.find((item) => item.tenantId === user.tenantId);
  const initialEntrance =
    data.entrances.find((item) => item.entranceId === (tenant?.entranceId ?? user.entranceIds[0])) ?? null;

  const [role, setRole] = useState<Role>(user.role);
  const [floorId, setFloorId] = useState(initialEntrance?.floorId ?? '');
  const [entranceId, setEntranceId] = useState(initialEntrance?.entranceId ?? '');
  const [cameraAccess, setCameraAccess] = useState(
    user.extraPermissions.includes('cameras.view') || user.role === 'owner' || user.role === 'parent' || user.role === 'tenant',
  );
  const [remoteAccess, setRemoteAccess] = useState(
    user.remoteUnlockEnabled || user.extraPermissions.includes('device.remoteUnlock'),
  );
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [accessBusy, setAccessBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Revoking keeps the profile and its tenancy; only access is suspended, so
  // restoring it from the same screen brings unlock and share keys back. An
  // ended access window also blocks every method until the date is extended.
  const accessPeriodEnded = Boolean(
    tenant && (tenant.status === 'expired' || hasTenantAccessEnded(tenant)),
  );
  const accessRevoked =
    user.status !== 'active' || Boolean(tenant && tenant.status !== 'active') || accessPeriodEnded;
  const remoteActive =
    user.remoteUnlockEnabled ||
    user.extraPermissions.includes('device.remoteUnlock') ||
    Boolean(tenant?.permissions.remoteUnlock);
  const remoteRevoked = accessRevoked || !remoteActive;
  const subjectIds = new Set([user.uid]);
  if (tenant) subjectIds.add(tenant.tenantId);
  const cards = data.rfidCards.filter(
    (card) => card.assignedUserId && subjectIds.has(card.assignedUserId),
  );
  const fingerprints = data.fingerprintRecords.filter(
    (record) => record.assignedUserId && subjectIds.has(record.assignedUserId),
  );
  const remoteAllowed = remoteActive && !accessRevoked;
  const rfidAllowed = !accessRevoked && cards.some((card) => card.enabled);
  const fingerprintAllowed = !accessRevoked && fingerprints.some((record) => record.enabled);
  const methodLocked =
    accessBusy || accessRevoked || currentUser?.uid === user.uid || user.role === 'owner';
  const changeAccess = async (enabled: boolean) => {
    if (enabled && tenant && hasTenantAccessEnded(tenant)) {
      toast.info(
        'Extend the access period',
        `${tenant.fullName}'s end date has passed. Extend it in Edit tenancy before restoring access.`,
      );
      return;
    }
    setAccessBusy(true);
    try {
      await data.setUserAccess(user.uid, enabled);
      setAccessOpen(false);
      toast.success(
        enabled ? 'Access restored' : 'Access revoked',
        enabled
          ? `${user.displayName} can unlock again and their active share keys were re-enabled.`
          : `${user.displayName} can no longer unlock. Their profile and share keys were kept and only suspended.`,
      );
    } catch (err) {
      toast.error(
        enabled ? 'Could not restore access' : 'Could not revoke access',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setAccessBusy(false);
    }
  };

  const changeMethod = async (method: AccessMethod, enabled: boolean) => {
    if (method === 'remote') setRemoteAccess(enabled);
    setAccessBusy(true);
    try {
      await data.setUserMethodAccess(user.uid, method, enabled);
      const label = METHOD_LABELS[method];
      toast.success(
        enabled ? `${label} restored` : `${label} revoked`,
        enabled
          ? `${user.displayName} can use ${label.toLowerCase()} again immediately.`
          : `${user.displayName} can no longer use ${label.toLowerCase()}. The profile and other methods are unchanged.`,
      );
    } catch (err) {
      toast.error(
        enabled ? `Could not restore ${METHOD_LABELS[method]}` : `Could not revoke ${METHOD_LABELS[method]}`,
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setAccessBusy(false);
    }
  };

  const floors = data.floors;
  const entrances = data.entrances.filter((entrance) => !floorId || entrance.floorId === floorId);
  const entranceCameras = data.cameras.filter((camera) => camera.entranceId === entranceId);

  const save = async () => {
    setError(null);
    const entrance = data.entrances.find((item) => item.entranceId === entranceId);
    if (!entrance) {
      setError('Choose the apartment / entrance this person may open.');
      return;
    }
    if (cameraAccess && entranceCameras.length === 0) {
      setError('No camera is configured for that entrance yet, so camera access cannot be granted.');
      return;
    }
    setBusy(true);
    try {
      const extra = new Set(user.extraPermissions);
      if (cameraAccess) extra.add('cameras.view');
      else extra.delete('cameras.view');
      if (remoteAccess) extra.add('device.remoteUnlock');
      else extra.delete('device.remoteUnlock');

      await data.updateUser(user.uid, {
        role,
        entranceIds: [entrance.entranceId],
        remoteUnlockEnabled: remoteAccess,
        cameraIds: cameraAccess ? entranceCameras.map((camera) => camera.cameraId) : [],
        extraPermissions: [...extra],
      });

      if (tenant) {
        await data.saveTenant({
          ...tenant,
          // Keep the tenancy's saved role in step with the role picked here, so
          // the Users badge and Access Logs keep showing the current category.
          role,
          floorId: entrance.floorId,
          floorName: entrance.floorName,
          entranceId: entrance.entranceId,
          permissions: {
            remoteUnlock: remoteAccess,
            cameraIds: cameraAccess ? entranceCameras.map((camera) => camera.cameraId) : [],
          },
        });
      }

      toast.success('User updated', 'Role, entrance and permissions were saved to the data layer.');
      onBack();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not save the user.';
      setError(message);
      toast.error('Update failed', message);
    } finally {
      setBusy(false);
    }
  };

  const protectedSelf = currentUser?.uid === user.uid;

  const deleteAccount = async () => {
    setDeleteBusy(true);
    try {
      await data.deleteUser(user.uid);
      toast.success(
        'User deleted',
        'The account, its tenancy, its share keys, RFID cards and fingerprints were deleted.',
      );
      setDeleteOpen(false);
      onBack();
    } catch (err) {
      toast.error('Could not delete user', err instanceof Error ? err.message : undefined);
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div>
      <ScreenHeader
        title="Edit User"
        back={onBack}
        actions={
          <Button variant="secondary" icon="whatsapp" onClick={onShare}>
            <span className="hidden sm:inline">Share key</span>
          </Button>
        }
      />

      <div className="mx-auto max-w-[900px]">
        <Card className="p-5 sm:p-7">
          {error && (
            <Alert tone="danger" className="mb-5">
              {error}
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-7 lg:grid-cols-[240px_minmax(0,1fr)]">
            <div className="flex flex-col items-center text-center lg:border-r lg:border-white/[0.07] lg:pr-7">
              <span className="inline-flex h-24 w-24 items-center justify-center rounded-full bg-emerald-400/10 text-brand-300">
                <Icon name="user" className="h-11 w-11" strokeWidth={1.5} />
              </span>
              <p className="mt-3 text-[16px] font-semibold text-navy-900">{user.displayName}</p>
              <p className="mt-0.5 break-all text-[12px] text-navy-400">{user.email}</p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                <Badge tone="brand">{ROLE_SHORT[role]}</Badge>
                <Badge tone={accessRevoked ? 'danger' : 'success'}>
                  {accessRevoked ? (accessPeriodEnded ? 'Expired' : 'Revoked') : 'Active'}
                </Badge>
                <Badge tone={remoteRevoked ? 'danger' : 'success'}>
                  Remote unlock: {remoteRevoked ? 'Revoked' : 'Active'}
                </Badge>
              </div>
              {protectedSelf && (
                <p className="mt-3 text-[10.5px] leading-relaxed text-navy-400">
                  Editing your own owner account can lock you out of administration.
                </p>
              )}
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Category" htmlFor="eu-role">
                  <Select
                    id="eu-role"
                    value={role}
                    onChange={(event) => setRole(event.target.value as Role)}
                  >
                    {ROLES.map((item) => (
                      <option key={item} value={item}>
                        {ROLE_LABELS[item]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Floor" htmlFor="eu-floor">
                  <Select
                    id="eu-floor"
                    value={floorId}
                    onChange={(event) => {
                      setFloorId(event.target.value);
                      setEntranceId('');
                    }}
                  >
                    <option value="">Select a floor…</option>
                    {floors.map((floor) => (
                      <option key={floor.floorId} value={floor.floorId}>
                        {floor.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label="Apartment"
                  htmlFor="eu-entrance"
                  className="sm:col-span-2"
                  hint="The apartment entrance this person is allowed to open. Access outside it is refused by the backend."
                >
                  <Select
                    id="eu-entrance"
                    value={entranceId}
                    onChange={(event) => setEntranceId(event.target.value)}
                  >
                    <option value="">Select an apartment entrance…</option>
                    {entrances.map((entrance) => (
                      <option key={entrance.entranceId} value={entrance.entranceId}>
                        {entrance.name} · {entrance.floorName}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>

              <div className="rounded-xl border border-white/10 p-4">
                <p className="mb-3 text-[12.5px] font-semibold text-navy-800">Access Permission</p>
                <div className="space-y-3.5">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-[12.5px] font-medium text-navy-800">Camera</p>
                      <p className="text-[11px] text-navy-400">
                        {entranceId
                          ? entranceCameras.length > 0
                            ? `${entranceCameras.length} camera${entranceCameras.length === 1 ? '' : 's'} at this entrance`
                            : 'No camera at this entrance'
                          : 'Select an apartment first'}
                      </p>
                    </div>
                    <Switch checked={cameraAccess} onChange={setCameraAccess} label="Camera access" />
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-[12.5px] font-medium text-navy-800">Remote Unlock</p>
                      <p className="text-[11px] text-navy-400">
                        Permits requesting an acknowledged, time-limited unlock
                      </p>
                    </div>
                    <Switch checked={remoteAccess} onChange={setRemoteAccess} label="Remote unlock" />
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-white/10 p-4">
                <p className="mb-1 text-[12.5px] font-semibold text-navy-800">Access methods</p>
                <p className="mb-3 text-[11px] leading-relaxed text-navy-400">
                  Revoke one method without disabling the profile. Remote unlock is refused by the backend
                  immediately; RFID and fingerprint changes reach the controller on its next heartbeat.
                </p>
                <div className="space-y-3.5">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-[12.5px] font-medium text-navy-800">Remote Unlock</p>
                      <p className="text-[11px] text-navy-400">
                        {remoteAllowed ? 'Active — may request an unlock' : 'Revoked — requests are refused'}
                      </p>
                    </div>
                    <Switch
                      checked={remoteAllowed}
                      disabled={methodLocked}
                      onChange={(next) => void changeMethod('remote', next)}
                      label="Remote unlock access"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-[12.5px] font-medium text-navy-800">RFID Access</p>
                      <p className="text-[11px] text-navy-400">
                        {cards.length === 0
                          ? 'No RFID card assigned'
                          : rfidAllowed
                            ? `Active — ${cards.filter((card) => card.enabled).length} card(s) allowed`
                            : 'Revoked — assigned cards are suspended'}
                      </p>
                    </div>
                    <Switch
                      checked={rfidAllowed}
                      disabled={methodLocked || cards.length === 0}
                      onChange={(next) => void changeMethod('rfid', next)}
                      label="RFID access"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-[12.5px] font-medium text-navy-800">Fingerprint Access</p>
                      <p className="text-[11px] text-navy-400">
                        {fingerprints.length === 0
                          ? 'No fingerprint assigned'
                          : fingerprintAllowed
                            ? `Active — ${fingerprints.filter((record) => record.enabled).length} template(s) allowed`
                            : 'Revoked — assigned templates are suspended'}
                      </p>
                    </div>
                    <Switch
                      checked={fingerprintAllowed}
                      disabled={methodLocked || fingerprints.length === 0}
                      onChange={(next) => void changeMethod('fingerprint', next)}
                      label="Fingerprint access"
                    />
                  </div>
                </div>
              </div>

              {!tenant && (
                <p className="rounded-lg bg-navy-50 px-3 py-2 text-[11.5px] leading-relaxed text-navy-500">
                  This account has no tenancy record, so floor and entrance are applied to the account's
                  entrance permission only. Cameras currently shared:{' '}
                  {cameraAccess
                    ? visibleCameras({ ...user, cameraIds: entranceCameras.map((camera) => camera.cameraId) }, entranceCameras).length
                    : 0}
                  .
                </p>
              )}
            </div>
          </div>

          <div className="mt-7 flex flex-wrap justify-end gap-2 border-t border-white/[0.07] pt-4">
            {!protectedSelf && user.role !== 'owner' && (
              <Button
                variant="secondary"
                icon={accessRevoked ? 'unlock' : 'lock'}
                onClick={() => (accessRevoked ? void changeAccess(true) : setAccessOpen(true))}
                loading={accessBusy}
                disabled={busy}
                className="mr-auto"
              >
                {accessRevoked ? 'Restore access' : 'Revoke access'}
              </Button>
            )}
            {!protectedSelf && (
              <Button
                variant="ghost"
                onClick={() => setDeleteOpen(true)}
                disabled={busy}
                className={user.role === 'owner' ? 'mr-auto text-coral-300 hover:bg-coral-500/15' : 'text-coral-300 hover:bg-coral-500/15'}
              >
                Delete user
              </Button>
            )}
            <Button variant="secondary" onClick={onBack} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={() => void save()} loading={busy}>
              Update
            </Button>
          </div>
        </Card>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        title="Delete user permanently?"
        description={`${user.displayName} will be removed from Users and Tenants, active share keys revoked, linked RFID cards and fingerprints disabled, and the profile record deleted. Access logs are kept.`}
        confirmLabel={deleteBusy ? 'Deleting…' : 'Delete user permanently'}
        tone="danger"
        busy={deleteBusy}
        onConfirm={() => void deleteAccount()}
        onCancel={() => setDeleteOpen(false)}
      />

      <ConfirmDialog
        open={accessOpen}
        title="Revoke unlock access?"
        description={`${user.displayName} will be blocked from unlocking immediately. Active share keys, RFID cards and fingerprints linked to this account are suspended, and the tenancy is disabled. Nothing is deleted — Restore access re-enables all of it.`}
        confirmLabel="Revoke access"
        tone="danger"
        busy={accessBusy}
        onConfirm={() => void changeAccess(false)}
        onCancel={() => setAccessOpen(false)}
      />
    </div>
  );
}

/** A compact per-method state pill that doubles as the revoke/restore control. */
function MethodPill({
  label,
  icon,
  active,
  enrolled = true,
  emptyLabel = 'None',
  disabled,
  onToggle,
}: {
  label: string;
  icon: IconName;
  active: boolean;
  enrolled?: boolean;
  emptyLabel?: string;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const state = enrolled ? (active ? 'Active' : 'Revoked') : emptyLabel;
  return (
    <button
      type="button"
      disabled={disabled || !enrolled}
      onClick={onToggle}
      title={
        !enrolled
          ? `No ${label.toLowerCase()} credential is assigned to this person yet.`
          : `${label}: ${state}. Click to ${active ? 'revoke' : 'restore'} this method only.`
      }
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
        !enrolled
          ? 'border-white/10 bg-white/[0.06] text-navy-400'
          : active
            ? 'border-emerald-300/30 bg-emerald-400/10 text-emerald-200 enabled:hover:bg-emerald-400/20'
            : 'border-coral-300/30 bg-coral-400/10 text-coral-200 enabled:hover:bg-coral-400/20'
      }`}
    >
      <Icon name={icon} className="h-3 w-3" />
      {label}: {state}
    </button>
  );
}

function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        checked
          ? 'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full bg-brand-600 transition-colors'
          : 'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full bg-white/20 transition-colors'
      }
    >
      <span
        className={
          checked
            ? 'inline-block h-[18px] w-[18px] translate-x-[23px] transform rounded-full bg-[#1b2536] shadow transition-transform'
            : 'inline-block h-[18px] w-[18px] translate-x-[3px] transform rounded-full bg-[#1b2536] shadow transition-transform'
        }
      />
    </button>
  );
}

/* ------------------------------------------------------------- tenant form */

const NO_EXPIRY_ISO = '2099-12-31T23:59:59.000Z';

function blankTenant(): Tenant {
  return {
    tenantId: createId('ten'),
    fullName: '',
    email: '',
    phone: '',
    floorId: '',
    floorName: '',
    entranceId: '',
    // A newly added user must be usable in Share Key straight away, so the
    // tenancy starts active and permits the remote unlock the key represents.
    status: 'active',
    validFrom: new Date().toISOString(),
    validUntil: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    permissions: { remoteUnlock: true, cameraIds: [] },
    isDemo: false,
    createdAt: new Date().toISOString(),
  };
}

function TenantForm({ open, tenant, onClose }: { open: boolean; tenant: Tenant | null; onClose: () => void }) {
  const data = useData();
  const toast = useToast();
  const [draft, setDraft] = useState<Tenant>(() => blankTenant());
  const [validityMode, setValidityMode] = useState<'date' | 'until-disabled'>('date');
  const [initialised, setInitialised] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const key = `${open}-${tenant?.tenantId ?? 'new'}`;
  if (open && initialised !== key) {
    setInitialised(key);
    setDraft(
      tenant
        ? { ...tenant, permissions: { ...tenant.permissions, cameraIds: [...tenant.permissions.cameraIds] } }
        : blankTenant(),
    );
    setValidityMode(tenant?.noExpiry ? 'until-disabled' : 'date');
    setError(null);
  }

  // Reset draft when closing so reopening 'Add user' starts clean without stale values
  if (!open && initialised !== null) {
    setInitialised(null);
    setDraft(blankTenant());
    setValidityMode('date');
  }

  const save = async () => {
    setError(null);
    if (!draft.fullName.trim()) {
      setError('Full name is required.');
      return;
    }
    const email = draft.email.trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError('Enter a valid email address, or leave email blank.');
      return;
    }
    const entranceId = draft.entranceId || data.entrances[0]?.entranceId || '';
    const entrance = data.entrances.find((item) => item.entranceId === entranceId);
    setBusy(true);
    try {
      await data.saveTenant({
        ...draft,
        fullName: draft.fullName.trim(),
        email,
        phone: draft.phone.trim(),
        noExpiry: validityMode === 'until-disabled',
        validFrom: new Date().toISOString(),
        validUntil: validityMode === 'until-disabled' ? NO_EXPIRY_ISO : draft.validUntil,
        entranceId,
        floorId: entrance?.floorId ?? draft.floorId,
        floorName: entrance?.floorName ?? draft.floorName,
      });
      toast.success(
        tenant ? 'Tenant updated' : 'User created',
        tenant
          ? 'Changes are stored in the data layer.'
          : 'They now appear in Users and in Share Key. Send an invitation so they can sign in.',
      );
      onClose();
    } catch (err) {
      toast.error('Could not save tenant', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  const cameras = data.cameras.filter((camera) => camera.entranceId === draft.entranceId);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tenant ? 'Edit tenancy' : 'Add user'}
      description="The user appears in Users and Share Key immediately. Their sign-in account is claimed through an invitation; no password is stored here."
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void save()} loading={busy}>
            {tenant ? 'Save changes' : 'Create user'}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Full name" htmlFor="ten-name">
          <Input
            id="ten-name"
            value={draft.fullName}
            onChange={(event) => setDraft({ ...draft, fullName: event.target.value })}
            placeholder="Tenant One"
          />
        </Field>
        <Field label="Email (optional)" htmlFor="ten-email">
          <Input
            id="ten-email"
            type="email"
            value={draft.email}
            onChange={(event) => setDraft({ ...draft, email: event.target.value })}
            placeholder="tenant1@example.com"
          />
        </Field>
        <Field label="Contact number" htmlFor="ten-phone">
          <Input
            id="ten-phone"
            value={draft.phone}
            onChange={(event) => setDraft({ ...draft, phone: event.target.value })}
            placeholder="+1 555 0123"
          />
        </Field>
        <Field label="Role" htmlFor="ten-role">
          <Select
            id="ten-role"
            value={draft.role ?? 'tenant'}
            onChange={(event) => setDraft({ ...draft, role: event.target.value as Role })}
          >
            {ROLES.map((item) => (
              <option key={item} value={item}>
                {ROLE_SHORT[item]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Status" htmlFor="ten-status">
          <Select
            id="ten-status"
            value={draft.status}
            onChange={(event) => setDraft({ ...draft, status: event.target.value as TenantStatus })}
          >
            <option value="active">Active</option>
            <option value="pending">Pending</option>
            <option value="disabled">Disabled</option>
            <option value="expired">Expired</option>
          </Select>
        </Field>
        <Field label="Floor" htmlFor="ten-floor">
          <Select
            id="ten-floor"
            value={draft.floorId}
            onChange={(event) => setDraft({ ...draft, floorId: event.target.value })}
          >
            <option value="">Select a floor…</option>
            {data.floors.map((floor) => (
              <option key={floor.floorId} value={floor.floorId}>
                {floor.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Apartment entrance (optional)"
          htmlFor="ten-entrance"
          hint="Defaults to the first configured entrance."
        >
          <Select
            id="ten-entrance"
            value={draft.entranceId}
            onChange={(event) => setDraft({ ...draft, entranceId: event.target.value })}
          >
            <option value="">Select an entrance…</option>
            {data.entrances
              .filter((entrance) => !draft.floorId || entrance.floorId === draft.floorId)
              .map((entrance) => (
                <option key={entrance.entranceId} value={entrance.entranceId}>
                  {entrance.name} · {entrance.floorName}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="Valid until" htmlFor="ten-until" className="sm:col-span-2">
          <div className="space-y-2.5">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={validityMode === 'until-disabled' ? 'primary' : 'secondary'}
                onClick={() => {
                  setValidityMode('until-disabled');
                  setDraft({ ...draft, noExpiry: true, validUntil: NO_EXPIRY_ISO });
                }}
              >
                Until I disable
              </Button>
              <Button
                type="button"
                size="sm"
                variant={validityMode === 'date' ? 'primary' : 'secondary'}
                onClick={() => {
                  setValidityMode('date');
                  if (draft.noExpiry) {
                    setDraft({
                      ...draft,
                      noExpiry: false,
                      validUntil: new Date(Date.now() + 365 * 86_400_000).toISOString(),
                    });
                  }
                }}
              >
                Specific date
              </Button>
            </div>
            {validityMode === 'date' ? (
              <Input
                id="ten-until"
                type="date"
                min={toDateInput(new Date())}
                value={toDateInput(draft.validUntil)}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    noExpiry: false,
                    validUntil: new Date(`${event.target.value}T23:59:59`).toISOString(),
                  })
                }
              />
            ) : (
              <p className="rounded-lg border border-white/10 bg-navy-50/60 px-3 py-2 text-[11.5px] leading-relaxed text-navy-500">
                Active until you disable this person in Users — no automatic expiry date.
              </p>
            )}
          </div>
        </Field>

        <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5 sm:col-span-2">
          <Toggle
            checked={draft.permissions.remoteUnlock}
            onChange={(next) =>
              setDraft({ ...draft, permissions: { ...draft.permissions, remoteUnlock: next } })
            }
            label="Allow remote unlock requests"
            description="The tenant may request an unlock; every request is still authorised, time-limited and acknowledged."
          />
        </div>

        {cameras.length > 0 && (
          <div className="sm:col-span-2">
            <p className="label">Camera access</p>
            <div className="space-y-2 rounded-xl border border-white/10 p-3">
              {cameras.map((camera) => {
                const checked = draft.permissions.cameraIds.includes(camera.cameraId);
                return (
                  <label key={camera.cameraId} className="flex items-center justify-between gap-3">
                    <span className="text-[12.5px] text-navy-700">{camera.name}</span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setDraft({
                          ...draft,
                          permissions: {
                            ...draft.permissions,
                            cameraIds: checked
                              ? draft.permissions.cameraIds.filter((id) => id !== camera.cameraId)
                              : [...draft.permissions.cameraIds, camera.cameraId],
                          },
                        })
                      }
                      className="h-4 w-4 rounded border-navy-300 text-brand-300"
                    />
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {error && (
          <div className="sm:col-span-2">
            <Alert tone="danger">{error}</Alert>
          </div>
        )}

        <div className="flex items-start gap-2 rounded-xl bg-navy-50 px-3.5 py-3 text-[11.5px] leading-relaxed text-navy-500 sm:col-span-2">
          <Icon name="shield" className="mt-0.5 h-4 w-4 shrink-0 text-navy-400" />
          A tenancy record never contains a password or device secret. The tenant signs in with their own
          account after accepting an invitation.
        </div>
      </div>
    </Modal>
  );
}
