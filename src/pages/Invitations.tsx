import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  IconButton,
  ScreenHeader,
  Select,
  StatusPill,
  useToast,
} from '../components/ui';
import { useShareOrigin } from '../lib/lanOrigin';
import { createId } from '../lib/events';
import { formatDate, formatDateTime } from '../lib/format';
import type { Invitation } from '../lib/types';
import { useAuth, useData } from '../state/AppProvider';

const DURATIONS = [
  { value: '1', label: '1 Day' },
  { value: '7', label: '7 Days' },
  { value: '30', label: '30 Days' },
  { value: '90', label: '90 Days' },
  { value: 'until-off', label: 'Until I turn off' },
];

// A far-future value keeps old readers compatible while noExpiry makes the
// intent explicit everywhere in the UI.
const NO_EXPIRY_ISO = '2099-12-31T23:59:59.000Z';

type ShareRecipient = {
  key: string;
  tenantId: string | null;
  userId?: string;
  fullName: string;
  email: string;
  phone: string;
  entranceId: string;
  source: 'tenant' | 'user';
};

function effectiveStatus(invitation: Invitation): Invitation['status'] {
  if (invitation.status === 'revoked') return 'revoked';
  if (invitation.uses >= invitation.maxUses) return 'used';
  if (!invitation.noExpiry && new Date(invitation.validUntil).getTime() < Date.now()) return 'expired';
  return invitation.status;
}

function expiryLabel(invitation: Invitation): string {
  return invitation.noExpiry ? 'No expiry — until revoked' : formatDate(invitation.validUntil);
}

function SelectAllCheckbox({
  checked,
  indeterminate,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      aria-label={label}
      title={label}
      className="h-4 w-4 cursor-pointer rounded border-navy-300 accent-brand-600"
    />
  );
}

export function Invitations() {
  const data = useData();
  const { user, demoMode } = useAuth();
  const shareOrigin = useShareOrigin();
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();

  const recipients = useMemo(() => {
    const tenantIds = new Set(data.tenants.map((tenant) => tenant.tenantId));
    const fromTenants: ShareRecipient[] = data.tenants.map((tenant) => ({
      key: tenant.tenantId,
      tenantId: tenant.tenantId,
      fullName: tenant.fullName,
      email: tenant.email,
      phone: tenant.phone,
      entranceId: tenant.entranceId,
      source: 'tenant',
    }));
    // Accounts can exist without a tenancy record (for example a tenant user
    // created by an administrator). They are still valid share targets.
    const fromUsers: ShareRecipient[] = data.users
      .filter((account) => account.role !== 'owner')
      .filter((account) => !account.tenantId || !tenantIds.has(account.tenantId))
      .map((account) => ({
        key: `user:${account.uid}`,
        tenantId: account.tenantId ?? null,
        userId: account.uid,
        fullName: account.displayName,
        email: account.email,
        phone: account.phone ?? '',
        entranceId: account.entranceIds.find((id) => id !== '*') ?? '',
        source: 'user' as const,
      }))
      .filter((recipient) => recipient.fullName.trim());
    return [...fromTenants, ...fromUsers].sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [data.tenants, data.users]);

  const requested = params.get('tenant');
  const [recipientKey, setRecipientKey] = useState(requested ?? '');
  const [duration, setDuration] = useState('7');
  const [busy, setBusy] = useState(false);
  const [generatedId, setGeneratedId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [deleting, setDeleting] = useState<Invitation | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // Bulk selection follows the visible list: switching between "This tenant"
  // and "All links" starts a fresh selection instead of silently acting on rows
  // the owner can no longer see.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  useEffect(() => {
    setSelected(new Set());
  }, [showAll, recipientKey]);
  // Data loads after the first render. Keep the selection valid instead of
  // leaving the dropdown and the header on different tenants.
  useEffect(() => {
    if (recipientKey && recipients.some((recipient) => recipient.key === recipientKey)) return;
    const requestedRecipient = requested
      ? recipients.find(
          (recipient) =>
            recipient.key === requested ||
            recipient.tenantId === requested ||
            recipient.userId === requested,
        )
      : undefined;
    const next = requestedRecipient?.key ?? recipients[0]?.key ?? '';
    if (next !== recipientKey) setRecipientKey(next);
  }, [recipients, recipientKey, requested]);

  const recipient = recipients.find((item) => item.key === recipientKey) ?? recipients[0] ?? null;
  const entrance = data.entrances.find((item) => item.entranceId === recipient?.entranceId);

  // A deleted user (or their tenancy) must never leave a ghost link behind:
  // drop any invitation whose owner no longer exists in Users/Tenants, even if
  // the database cascade has not caught up yet.
  const existingUserIds = new Set(data.users.map((account) => account.uid));
  const existingTenantIds = new Set(data.tenants.map((tenant) => tenant.tenantId));
  const invitations = data.invitations
    .filter((invitation) => {
      if (invitation.tenantId) return existingTenantIds.has(invitation.tenantId);
      if (invitation.recipientUserId) return existingUserIds.has(invitation.recipientUserId);
      return true;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const scoped = invitations.filter((invitation) => {
    if (!recipient) return true;
    if (recipient.tenantId) return invitation.tenantId === recipient.tenantId;
    return invitation.recipientUserId === recipient.userId;
  });

  const generated = invitations.find((invitation) => invitation.invitationId === generatedId);
  const current =
    generated ??
    scoped.find((invitation) => effectiveStatus(invitation) === 'active') ??
    null;

  // "All links" lets an owner find and delete an active or revoked link even
  // after they switched the tenant selector.
  const listed = showAll ? invitations : scoped;

  const selectedIds = invitations
    .filter((invitation) => selected.has(invitation.invitationId))
    .map((invitation) => invitation.invitationId);
  const selectedVisible = listed.filter((invitation) => selected.has(invitation.invitationId));
  const allVisibleSelected = listed.length > 0 && selectedVisible.length === listed.length;

  const toggleSelected = (invitationId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(invitationId)) next.delete(invitationId);
      else next.add(invitationId);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (listed.every((invitation) => next.has(invitation.invitationId))) {
        for (const invitation of listed) next.delete(invitation.invitationId);
      } else {
        for (const invitation of listed) next.add(invitation.invitationId);
      }
      return next;
    });
  };
  const tenantOf = (invitation: Invitation) =>
    data.tenants.find((tenant) => tenant.tenantId === invitation.tenantId) ?? null;
  const accountOf = (invitation: Invitation) =>
    invitation.recipientUserId
      ? data.users.find((account) => account.uid === invitation.recipientUserId) ?? null
      : null;
  const linkOwnerName = (invitation: Invitation) =>
    tenantOf(invitation)?.fullName ??
    accountOf(invitation)?.displayName ??
    invitation.tenantName;
  const linkOwnerId = (invitation: Invitation) =>
    invitation.tenantId ?? invitation.recipientUserId ?? '';

  const linkFor = (invitation: Invitation) =>
    `${shareOrigin}/invite/${invitation.token}`;

  const generate = async () => {
    if (!recipient) {
      toast.error('No tenant selected', 'Create a tenant or tenant user first, then generate the link.');
      return;
    }
    if (!recipient.entranceId) {
      toast.error('No entrance assigned', 'Assign an entrance to this tenant before sharing a key.');
      return;
    }
    setBusy(true);
    try {
      const noExpiry = duration === 'until-off';
      const invitation: Invitation = {
        invitationId: createId('inv'),
        token: `inv_${createId('tok').slice(4)}${Math.random().toString(36).slice(2, 10)}`,
        tenantName: recipient.fullName,
        phone: recipient.phone,
        tenantId: recipient.tenantId ?? undefined,
        recipientUserId: recipient.userId ?? null,
        entranceId: recipient.entranceId,
        // A share link is a remote-unlock grant; the link screen has no other
        // capabilities. The tenant's normal account permissions remain separate.
        permissionLevel: 'remote-unlock',
        validFrom: new Date().toISOString(),
        validUntil: noExpiry
          ? NO_EXPIRY_ISO
          : new Date(Date.now() + Number(duration) * 86_400_000).toISOString(),
        noExpiry,
        maxUses: 1,
        uses: 0,
        status: 'active',
        createdAt: new Date().toISOString(),
        createdBy: user?.uid ?? 'system',
        isDemo: demoMode,
      };
      await data.saveInvitation(invitation);
      setGeneratedId(invitation.invitationId);
      toast.success(
        'Secure link generated',
        demoMode
          ? 'Demo invitation — no real identity provider is involved and the link carries no device secret.'
          : noExpiry
            ? 'Share it privately. This link stays active until you revoke it.'
            : 'Share it privately. The link expires and can be revoked at any time.',
      );
    } catch (err) {
      toast.error('Could not create invitation', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async (invitation: Invitation | null) => {
    if (!invitation) {
      toast.info('Generate a link first', 'Choose a tenant and press Generate link.');
      return;
    }
    const link = linkFor(invitation);
    try {
      await navigator.clipboard.writeText(link);
      toast.success('Link copied', 'Paste it into a private message to the tenant.');
    } catch {
      // Non-secure origins (for example an http:// LAN address) have no async
      // clipboard, and some browsers reject writeText even when it exists, so
      // fall back to a temporary textarea. The link stays visible in the panel
      // above if both fail, so it can still be selected by hand.
      let copied = false;
      const area = document.createElement('textarea');
      try {
        area.value = link;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '0';
        area.style.left = '0';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.focus();
        area.select();
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      } finally {
        area.remove();
      }
      if (copied) {
        toast.success('Link copied', 'Paste it into a private message to the tenant.');
      } else {
        toast.error('Clipboard unavailable', `Copy this link manually: ${link}`);
      }
    }
  };

  const whatsapp = (invitation: Invitation | null) => {
    if (!invitation) {
      toast.info('Generate a link first', 'Choose a tenant and press Generate link.');
      return;
    }
    const digits = invitation.phone.replace(/[^\d]/g, '');
    const message = [
      `Hello ${invitation.tenantName},`,
      '',
      'You have been invited to Mahfooz Homes for your building entrance.',
      `Open your secure invitation: ${linkFor(invitation)}`,
      invitation.noExpiry
        ? 'This invitation has no expiry; it stays active until an administrator revokes it.'
        : `Valid until ${formatDate(invitation.validUntil)}.`,
      '',
      'This link does not contain door, device or camera credentials.',
    ].join('\n');
    const url = digits
      ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}`
      : `https://wa.me/?text=${encodeURIComponent(message)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const revoke = async () => {
    if (!revoking) return;
    setRevokeBusy(true);
    try {
      await data.revokeInvitation(revoking.invitationId);
      toast.success('Invitation revoked', 'The link can no longer be used to claim access.');
      if (revoking.invitationId === generatedId) setGeneratedId(null);
      setRevoking(null);
    } catch (err) {
      toast.error('Could not revoke invitation', err instanceof Error ? err.message : undefined);
    } finally {
      setRevokeBusy(false);
    }
  };

  const removeSelected = async () => {
    if (selectedIds.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const count = await data.deleteInvitations(selectedIds);
      toast.success(
        `${count} link${count === 1 ? '' : 's'} deleted`,
        'Their tokens were removed; anyone still holding one is refused immediately.',
      );
      if (generatedId && selectedIds.includes(generatedId)) setGeneratedId(null);
      setSelected(new Set());
      setBulkOpen(false);
    } catch (err) {
      toast.error('Could not delete the selected links', err instanceof Error ? err.message : undefined);
    } finally {
      setBulkBusy(false);
    }
  };

  const removeLink = async () => {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await data.deleteInvitation(deleting.invitationId);
      toast.success(
        'Link deleted',
        'The invitation and its token were removed; anyone holding it can no longer use it.',
      );
      if (deleting.invitationId === generatedId) setGeneratedId(null);
      setDeleting(null);
    } catch (err) {
      toast.error('Could not delete link', err instanceof Error ? err.message : undefined);
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div>
      <ScreenHeader
        title="Share Key to Tenant"
        back={() => navigate('/tenants')}
        actions={demoMode ? <Badge tone="demo">Demo links</Badge> : undefined}
      />

      {!data.loading && recipients.length === 0 && (
        <Alert tone="info" className="mb-4" title="No tenant yet">
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1">
              Add a user first. Open Users goes straight to the user list and opens the add-user form,
              so no separate tenant record has to be created before you can share a key.
            </p>
            <Button size="sm" icon="plus" onClick={() => navigate('/tenants?new=1')}>
              Open Users
            </Button>
          </div>
        </Alert>
      )}

      <div className="mx-auto max-w-[900px]">
        <Card className="p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <Avatar
                name={recipient?.fullName ?? 'Tenant'}
                size="lg"
                className="h-14 w-14 bg-emerald-400/10 text-[15px] font-semibold text-brand-300"
              />
              <div className="min-w-0">
                <p className="truncate text-[15px] font-semibold text-navy-900">
                  {recipient?.fullName ?? 'No tenant selected'}
                </p>
                <p className="truncate text-[12px] text-navy-400">
                  {recipient?.email ?? 'Add a tenant to share a key'}
                </p>
                <p className="truncate text-[11px] text-navy-400">
                  {entrance ? `${entrance.name} · ${entrance.floorName}` : 'No entrance assigned'}
                </p>
                <p className="mono mt-0.5 truncate text-[10px] uppercase tracking-[0.08em] text-navy-400">
                  TENANT · {recipient?.tenantId ?? recipient?.userId ?? 'no id'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <label className="block text-[11.5px] font-medium text-navy-600">
                <span className="mb-1 block">Tenant or user</span>
                <Select
                  value={recipient?.key ?? ''}
                  onChange={(event) => {
                    setRecipientKey(event.target.value);
                    setGeneratedId(null);
                  }}
                  className="h-10 w-full min-w-[190px]"
                >
                  {recipients.length === 0 && <option value="">No tenants yet</option>}
                  {recipients.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.fullName}
                      {item.source === 'user' ? ' (user account)' : ''}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="block text-[11.5px] font-medium text-navy-600">
                <span className="mb-1 block">Access Duration</span>
                <Select
                  value={duration}
                  onChange={(event) => setDuration(event.target.value)}
                  className="h-10 w-[155px]"
                >
                  {DURATIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
          </div>

          <div className="mt-5 rounded-xl border border-white/10 bg-[#1b2536] px-5 py-6 text-center">
            <span className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-brand-300">
              <Icon name="link" className="h-5 w-5" />
            </span>
            <p className="mt-2 text-[13px] font-semibold text-navy-900">Secure Access Link</p>
            {current ? (
              <>
                <p className="mx-auto mt-1 max-w-full break-all px-2 text-[13px] font-medium text-navy-800">
                  {linkFor(current)}
                </p>
                <p className="mt-1.5 text-[11px] text-navy-500">
                  {current.noExpiry
                    ? 'No expiry — active until manually revoked'
                    : `Expires ${formatDateTime(current.validUntil)}`}{' '}
                  · single use · {current.permissionLevel.replace('-', ' ')}
                </p>
              </>
            ) : (
              <p className="mx-auto mt-1 max-w-md text-[12px] leading-relaxed text-navy-500">
                {recipient
                  ? 'No active link for this tenant. Choose a duration and generate one — the token is random, single-use and contains no device credentials.'
                  : 'No tenant selected. Add a tenant or tenant user, then generate a secure link.'}
              </p>
            )}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <Button
              variant="secondary"
              icon="copy"
              onClick={() => void copyLink(current)}
              className="min-w-[140px] justify-center"
            >
              Copy Link
            </Button>
            <Button
              icon="whatsapp"
              onClick={() => whatsapp(current)}
              className="min-w-[180px] justify-center bg-[#0f766e] text-white hover:bg-[#115e59]"
            >
              Share via WhatsApp
            </Button>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.07] pt-4">
            <p className="text-[11px] leading-relaxed text-navy-400">
              {current
                ? current.noExpiry
                  ? 'Anyone with this link can claim the invitation until you revoke it.'
                  : 'Anyone with this link can claim the invitation until it expires or is revoked.'
                : 'Generating a new link does not disable older links; revoke them below if needed.'}
            </p>
            <div className="flex gap-2">
              {current && effectiveStatus(current) === 'active' && (
                <Button variant="ghost" size="sm" onClick={() => setRevoking(current)} className="text-coral-300">
                  Revoke link
                </Button>
              )}
              {current && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon="trash"
                  onClick={() => setDeleting(current)}
                  className="text-coral-300 hover:bg-coral-500/15"
                >
                  Delete link
                </Button>
              )}
              <Button size="sm" icon="plus" loading={busy} onClick={() => void generate()}>
                Generate link
              </Button>
            </div>
          </div>
        </Card>

        {demoMode && (
          <Alert tone="warning" className="mt-4" title="Demo invitations">
            These links are generated by the demo data layer. They open the invitation screen but do not
            create a real account in an identity provider.
          </Alert>
        )}

        <Card className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] px-5 py-3.5">
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold text-navy-900">Shared access links</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-navy-400">
                Tenant, status and expiry for every link. Active and revoked links can both be deleted.
              </p>
            </div>
            <div className="flex items-center rounded-full border border-white/10 bg-[#1b2536] p-0.5">
              {(
                [
                  { key: false, label: 'This tenant' },
                  { key: true, label: `All links (${invitations.length})` },
                ] as const
              ).map((option) => (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={showAll === option.key}
                  onClick={() => setShowAll(option.key)}
                  className={
                    showAll === option.key
                      ? 'rounded-full bg-brand-600 px-3 py-1 text-[11px] font-semibold text-white'
                      : 'rounded-full px-3 py-1 text-[11px] font-medium text-navy-400 transition hover:text-navy-800'
                  }
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          {listed.length === 0 ? (
            <p className="px-5 py-10 text-center text-[12.5px] text-navy-400">
              No invitations for this tenant yet.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-white/[0.07] px-5 py-2.5">
                <label className="flex cursor-pointer select-none items-center gap-2 text-[11.5px] font-medium text-navy-600">
                  <SelectAllCheckbox
                    checked={allVisibleSelected}
                    indeterminate={selectedVisible.length > 0 && !allVisibleSelected}
                    onChange={toggleAllVisible}
                    label={showAll ? 'Select all links' : 'Select all links for this tenant'}
                  />
                  Select all
                </label>
                <span className="text-[11px] text-navy-400">
                  {selectedIds.length} selected
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  icon="trash"
                  className="ml-auto text-coral-300"
                  disabled={selectedIds.length === 0}
                  onClick={() => setBulkOpen(true)}
                >
                  Delete selected
                </Button>
              </div>
              <ul className="divide-y divide-white/[0.07]">
              {listed.map((invitation) => {
                const status = effectiveStatus(invitation);
                const ownerId = linkOwnerId(invitation);
                return (
                  <li key={invitation.invitationId} className="flex flex-wrap items-center gap-3 px-5 py-3">
                    <input
                      type="checkbox"
                      checked={selected.has(invitation.invitationId)}
                      onChange={() => toggleSelected(invitation.invitationId)}
                      aria-label={`Select link for ${linkOwnerName(invitation)}`}
                      className="h-4 w-4 shrink-0 cursor-pointer rounded border-navy-300 accent-brand-600"
                    />
                    <div className="min-w-[9rem] flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <p className="truncate text-[13px] font-semibold text-navy-900">
                          {linkOwnerName(invitation)}
                        </p>
                        <span className="shrink-0 rounded-full border border-amber-300/30 bg-amber-400/[0.15] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-amber-200">
                          Tenant
                        </span>
                      </div>
                      {ownerId && (
                        <p className="mono truncate text-[10px] uppercase tracking-[0.08em] text-navy-400">
                          {ownerId}
                        </p>
                      )}
                      <p className="truncate text-[11px] capitalize text-navy-400">
                        {invitation.permissionLevel.replace('-', ' ')} · {expiryLabel(invitation)} ·{' '}
                        {invitation.uses}/{invitation.maxUses} uses · created{' '}
                        {formatDate(invitation.createdAt)}
                      </p>
                    </div>
                    <StatusPill status={status} className="shrink-0" />
                    <div className="ml-auto flex shrink-0 items-center gap-1">
                      <IconButton
                        icon="copy"
                        label="Copy invitation link"
                        onClick={() => void copyLink(invitation)}
                      />
                      <IconButton
                        icon="whatsapp"
                        label={`Share with ${linkOwnerName(invitation)} on WhatsApp`}
                        onClick={() => whatsapp(invitation)}
                        className="text-emerald-300 hover:bg-emerald-400/[0.12]"
                      />
                      {status === 'active' && (
                        <IconButton
                          icon="close"
                          label="Revoke invitation"
                          onClick={() => setRevoking(invitation)}
                          className="text-coral-300 hover:bg-coral-500/15"
                        />
                      )}
                      <IconButton
                        icon="trash"
                        label={`Delete link for ${linkOwnerName(invitation)}`}
                        onClick={() => setDeleting(invitation)}
                        className="text-coral-300 hover:bg-coral-500/15"
                      />
                    </div>
                  </li>
                );
              })}
              </ul>
            </>
          )}
        </Card>

        <p className="mt-3 text-[11px] leading-relaxed text-navy-400">
          WhatsApp opens with a pre-filled message through wa.me; the app never reads your chats or posts on
          your behalf. Invitations contain a signed token and permission level only — never ESP32 tokens, RTSP
          credentials or permanent unlock secrets.
        </p>
      </div>

      <ConfirmDialog
        open={Boolean(revoking)}
        title="Revoke invitation?"
        description={`${revoking?.tenantName ?? ''} will no longer be able to use this link.`}
        confirmLabel="Revoke invitation"
        busy={revokeBusy}
        onConfirm={() => void revoke()}
        onCancel={() => setRevoking(null)}
      />

      <ConfirmDialog
        open={bulkOpen}
        title={`Delete ${selectedIds.length} selected link${selectedIds.length === 1 ? '' : 's'}?`}
        description="Every selected token is removed from the database permanently. Anyone still holding one of these links is refused immediately; active links stop unlocking the door. To keep the audit rows instead, cancel and revoke them individually. This cannot be undone."
        confirmLabel={bulkBusy ? 'Deleting…' : 'Delete selected links'}
        tone="danger"
        busy={bulkBusy}
        onConfirm={() => void removeSelected()}
        onCancel={() => setBulkOpen(false)}
        onClose={() => setBulkOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        title={
          deleting && effectiveStatus(deleting) === 'active'
            ? 'Delete an active access link?'
            : 'Delete this access link?'
        }
        description={
          deleting && effectiveStatus(deleting) === 'active'
            ? `${deleting ? linkOwnerName(deleting) : 'This tenant'} can still use this link to unlock the door. Deleting removes the token immediately — anyone who already has the link will be refused. To keep the audit row instead, cancel and revoke it.`
            : 'The link and its token are removed permanently from the database. The invitation history entry disappears.'
        }
        confirmLabel={deleteBusy ? 'Deleting…' : 'Delete link permanently'}
        tone="danger"
        busy={deleteBusy}
        onConfirm={() => void removeLink()}
        onCancel={() => setDeleting(null)}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}
