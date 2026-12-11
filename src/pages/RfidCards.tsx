import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import {
  ActionMenu,
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Field,
  IconTile,
  Input,
  Modal,
  ScreenHeader,
  Segmented,
  Select,
  Toggle,
  useToast,
} from '../components/ui';
import { CredentialUserPicker } from '../components/CredentialUserPicker';
import { SelectAllCheckbox } from '../components/SelectAllCheckbox';
import {
  credentialPeople,
  credentialPersonAccess,
  isAutoCredentialLabel,
  isUnrecognizedCard,
  type CredentialPerson,
} from '../lib/credentials';
import { formatDate, normalizeUid } from '../lib/format';
import { ROLES, ROLE_SHORT } from '../lib/permissions';
import type { CredentialRole, RfidCard, Role } from '../lib/types';
import { cancelEnrollment } from '../services/unlockService';
import type { EnrollmentOutcome } from '../services/unlockService';
import { useAuth, useData } from '../state/AppProvider';

const UID_PATTERN = /^[A-Za-z0-9:_-]{4,32}$/;

function roleLabel(role: CredentialRole) {
  return role === 'unknown' ? 'Unknown' : ROLE_SHORT[role];
}

export function RfidCards() {
  const data = useData();
  const { demoMode } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();
  const [addOpen, setAddOpen] = useState(params.get('new') === '1');
  const [editing, setEditing] = useState<RfidCard | null>(null);
  const [deleting, setDeleting] = useState<RfidCard | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [reconcileBusy, setReconcileBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteBusy, setBulkDeleteBusy] = useState(false);

  // A credential linked to a person or tenancy that no longer exists is an
  // orphan: hide it so a deleted user's name never survives in Manage RFID.
  const validAssigneeIds = useMemo(
    () => new Set([...data.users.map((account) => account.uid), ...data.tenants.map((tenant) => tenant.tenantId)]),
    [data.users, data.tenants],
  );

  // The banner must use the same source of truth as the list: an orphaned or
  // deleted-assignee card is hidden everywhere, never shown as an active or
  // duplicate card.
  const unknownCards = useMemo(
    () => data.rfidCards.filter(
      (card) => isUnrecognizedCard(card) && (!card.assignedUserId || validAssigneeIds.has(card.assignedUserId)),
    ),
    [data.rfidCards, validAssigneeIds],
  );
  const cards = useMemo(() => {
    const term = query.trim().toLowerCase();
    return data.rfidCards
      .filter((card) => {
        if (card.assignedUserId && !validAssigneeIds.has(card.assignedUserId)) return false;
        if (status === 'enabled' && !card.enabled) return false;
        if (status === 'disabled' && card.enabled) return false;
        if (!term) return true;
        return `${card.uid} ${card.label} ${card.assignedName}`.toLowerCase().includes(term);
      })
      .sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
  }, [data.rfidCards, query, status, validAssigneeIds]);

  // A filter change defines a new working set, so a selection from the previous
  // view must not survive and delete hidden rows.
  useEffect(() => {
    setSelectedIds(new Set());
    setBulkDeleteOpen(false);
  }, [query, status]);

  const selectedCards = useMemo(
    () => cards.filter((card) => selectedIds.has(card.cardId)),
    [cards, selectedIds],
  );
  const allSelected = cards.length > 0 && selectedCards.length === cards.length;
  const someSelected = selectedCards.length > 0 && !allSelected;

  const toggleOne = (cardId: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      const everySelected = cards.length > 0 && cards.every((card) => next.has(card.cardId));
      if (everySelected) {
        for (const card of cards) next.delete(card.cardId);
      } else {
        for (const card of cards) next.add(card.cardId);
      }
      return next;
    });
  };

  const toggle = async (card: RfidCard) => {
    try {
      await data.saveRfidCard({ ...card, enabled: !card.enabled });
      toast.success(
        card.enabled ? 'Card disabled' : 'Card enabled',
        `${card.label} — ${card.enabled ? 'rejected at the entrance' : 'access restored'} within one heartbeat.`,
      );
    } catch (err) {
      toast.error('Update failed', err instanceof Error ? err.message : undefined);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    // Optimistic: the row is hidden at once and further deletions queue behind
    // the controller request instead of failing on a rate limit.
    const target = deleting;
    setDeleting(null);
    setDeleteBusy(true);
    try {
      const result = await data.removeRfidCard(target);
      if (!result.ok) {
        toast.error('Card not deleted', result.message);
        return;
      }
      toast.success('Card deleted', result.message);
    } catch (err) {
      toast.error('Could not remove card', err instanceof Error ? err.message : undefined);
    } finally {
      setDeleteBusy(false);
    }
  };

  const bulkDelete = async () => {
    if (selectedCards.length === 0 || bulkDeleteBusy) return;
    setBulkDeleteBusy(true);
    // Reuse the single-card service per row so the controller queue, tombstones
    // and rollback behave exactly as a manual delete.
    const targets = selectedCards;
    const failed = new Set<string>();
    let lastMessage: string | undefined;
    try {
      for (const card of targets) {
        try {
          const result = await data.removeRfidCard(card);
          if (!result.ok) {
            failed.add(card.cardId);
            lastMessage = result.message;
          }
        } catch (err) {
          failed.add(card.cardId);
          lastMessage = err instanceof Error ? err.message : undefined;
        }
      }
      const deleted = targets.length - failed.size;
      // Keep only cards that failed selected, so they can be retried.
      setSelectedIds(failed);
      setBulkDeleteOpen(false);
      if (failed.size === 0) {
        toast.success(
          'Cards deleted',
          `${deleted} card${deleted === 1 ? '' : 's'} deleted from the controller and the website.`,
        );
      } else {
        toast.error(
          'Some cards were not deleted',
          `${deleted} of ${targets.length} cards were deleted.${lastMessage ? ` ${lastMessage}` : ''}`,
        );
      }
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  const confirmClear = async () => {
    setClearBusy(true);
    try {
      const result = await data.clearRfidCards();
      if (!result.ok) {
        toast.error('Cards not cleared', result.message);
        return;
      }
      toast.success('All RFID cards cleared', result.message);
      setClearOpen(false);
    } catch (err) {
      toast.error('Could not clear cards', err instanceof Error ? err.message : undefined);
    } finally {
      setClearBusy(false);
    }
  };

  const confirmReconcile = async () => {
    setReconcileBusy(true);
    try {
      const result = await data.reconcileRfidCards();
      if (!result.ok) toast.error('RFID not reconciled', result.message);
      else toast.success('RFID reconciled', result.message);
      setReconcileOpen(false);
    } catch (err) {
      toast.error('Reconcile failed', err instanceof Error ? err.message : undefined);
    } finally {
      setReconcileBusy(false);
    }
  };

  return (
    <div>
      <ScreenHeader
        title="Manage RFID Cards"
        back={() => navigate('/')}
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Button
              variant="secondary"
              icon="refresh"
              loading={reconcileBusy}
              onClick={() => setReconcileOpen(true)}
              className="w-full justify-center whitespace-nowrap sm:w-auto"
            >
              Reconcile RFID sensor
            </Button>
            <Button
              variant="secondary"
              icon="trash"
              onClick={() => setClearOpen(true)}
              className="w-full justify-center whitespace-nowrap sm:w-auto"
            >
              Clear all
            </Button>
            <Button icon="plus" onClick={() => setAddOpen(true)} className="w-full justify-center whitespace-nowrap sm:w-auto">
              Add RFID Card
            </Button>
          </div>
        }
      />

      <div className="mx-auto max-w-[860px]">
        {unknownCards.length > 0 && (
          <Alert
            tone="warning"
            className="mb-3"
            title={`${unknownCards.length} unrecognised card${unknownCards.length === 1 ? '' : 's'}`}
            action={
              <Button size="sm" variant="secondary" onClick={() => setEditing(unknownCards[0])}>
                Assign
              </Button>
            }
          >
            These UIDs were read at the entrance but are not linked to a person, or are disabled. Assign them
            to grant access, or leave them disabled to keep them rejected.
          </Alert>
        )}

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Segmented
            ariaLabel="Filter cards"
            value={status}
            onChange={setStatus}
            options={[
              { value: 'all', label: 'All', count: data.rfidCards.filter((card) => !card.assignedUserId || validAssigneeIds.has(card.assignedUserId)).length },
              { value: 'enabled', label: 'Active', count: data.rfidCards.filter((card) => (!card.assignedUserId || validAssigneeIds.has(card.assignedUserId)) && card.enabled).length },
              { value: 'disabled', label: 'Disabled', count: data.rfidCards.filter((card) => (!card.assignedUserId || validAssigneeIds.has(card.assignedUserId)) && !card.enabled).length },
            ]}
          />
          <div className="relative ml-auto w-full sm:w-60">
            <Icon
              name="search"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy-300"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search UID, label, person…"
              aria-label="Search RFID cards"
              className="h-10 pl-9"
            />
          </div>
        </div>

        <Card>
          {cards.length === 0 ? (
            <div className="px-5 py-14 text-center">
              <IconTile icon="card" tone="brand" size="lg" className="mx-auto rounded-full" />
              <p className="mt-3 text-[13.5px] font-semibold text-navy-800">No RFID cards</p>
              <p className="mx-auto mt-1 max-w-sm text-[12px] leading-relaxed text-navy-500">
                Read a card through the controller, or record a UID you already know. A manually entered UID
                must still be added to the controller's offline allow-list.
              </p>
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                <Button icon="plus" onClick={() => setAddOpen(true)}>
                  Add RFID Card
                </Button>
                <Button
                  variant="secondary"
                  icon="refresh"
                  onClick={() => setReconcileOpen(true)}
                  className="w-full justify-center whitespace-nowrap sm:w-auto"
                >
                  Reconcile RFID sensor
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-3 border-b border-white/[0.07] bg-[#192234] px-4 py-2.5 sm:px-5">
                <SelectAllCheckbox
                  checked={allSelected}
                  indeterminate={someSelected}
                  onChange={toggleAll}
                  label="Select all RFID cards"
                />
                <span className="text-[12px] font-medium text-navy-600">Select all</span>
                <span className="mono text-[10.5px] uppercase tracking-[0.1em] text-navy-400">
                  {cards.length} {cards.length === 1 ? 'card' : 'cards'}
                </span>
                <div className="ml-auto flex items-center gap-2">
                  {selectedCards.length > 0 && (
                    <span className="text-[11.5px] font-medium text-navy-500">
                      {selectedCards.length} selected
                    </span>
                  )}
                  <Button
                    variant="danger"
                    size="sm"
                    icon="trash"
                    disabled={selectedCards.length === 0 || bulkDeleteBusy}
                    onClick={() => setBulkDeleteOpen(true)}
                  >
                    Delete{selectedCards.length > 0 ? ` (${selectedCards.length})` : ''}
                  </Button>
                </div>
              </div>
              <ul className="divide-y divide-white/[0.07]">
                {cards.map((card) => (
                  <li key={card.cardId} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(card.cardId)}
                      onChange={() => toggleOne(card.cardId)}
                      aria-label={`Select ${card.label}`}
                      className="h-4 w-4 shrink-0 cursor-pointer rounded border-navy-300 accent-brand-600"
                    />
                    <IconTile icon="card" tone="brand" className="rounded-full" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13.5px] font-semibold text-navy-900">{card.label}</p>
                    <p className="truncate text-[11.5px] text-navy-400">
                      UID: <span className="font-mono">{card.uid}</span> · {roleLabel(card.role)}
                      {card.source === 'manual' && ' · manual entry'}
                      {card.source === 'demo' && ' · demo'}
                    </p>
                  </div>
                  <Badge tone={card.enabled ? 'success' : 'danger'}>
                    {card.enabled ? 'Active' : 'Disabled'}
                  </Badge>
                  <ActionMenu
                    label={`Actions for ${card.label}`}
                    items={[
                      {
                        label: 'Rename / link user',
                        icon: 'edit',
                        onSelect: () => setEditing(card),
                      },
                      {
                        label: card.enabled ? 'Disable' : 'Enable',
                        icon: 'power',
                        onSelect: () => void toggle(card),
                      },
                      {
                        label: 'Remove',
                        icon: 'trash',
                        tone: 'danger',
                        onSelect: () => setDeleting(card),
                      },
                    ]}
                  />
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>

        <div className="mt-3 space-y-2">
          {demoMode && <Badge tone="demo">Demo records</Badge>}
          <p className="text-[11px] leading-relaxed text-navy-400">
            UIDs may be stored in the backend; the controller keeps its own allow-list so RFID access works
            offline. Cards already saved on the controller are imported automatically. Deleting a card removes
            it from the controller and the website, while disabling a card is enforced within one heartbeat.
          </p>
        </div>
      </div>

      <AddRfidModal open={addOpen} onClose={() => setAddOpen(false)} />
      <EditRfidModal card={editing} onClose={() => setEditing(null)} />

      <Modal
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        title="Delete RFID card?"
        description="The controller deletes the UID from its local allow-list first; the website record is removed only after the controller confirms."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)} disabled={deleteBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()} loading={deleteBusy}>
              Delete from controller
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {deleting?.label} · <span className="font-mono">{deleting?.uid}</span>
        </p>
      </Modal>

      <ConfirmDialog
        open={bulkDeleteOpen}
        title={`Delete ${selectedCards.length} RFID card${selectedCards.length === 1 ? '' : 's'}?`}
        description="Each selected UID is deleted from the controller's local allow-list first, and its website record is removed only after the controller confirms. The controller must be online. This cannot be undone."
        confirmLabel={bulkDeleteBusy ? 'Deleting…' : 'Delete selected'}
        tone="danger"
        busy={bulkDeleteBusy}
        onConfirm={() => void bulkDelete()}
        onCancel={() => setBulkDeleteOpen(false)}
        onClose={() => setBulkDeleteOpen(false)}
      />

      <Modal
        open={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        title="Reconcile RFID sensor?"
        description="Ghost, stale, orphan and duplicate cards are permanently deleted from the controller and the database; valid active cards are kept."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setReconcileOpen(false)} disabled={reconcileBusy}>
              Cancel
            </Button>
            <Button onClick={() => void confirmReconcile()} loading={reconcileBusy}>
              Reconcile sensor
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {data.rfidCards.length} database record{data.rfidCards.length === 1 ? '' : 's'} will be checked against the controller. Ghost cards are deleted from the hardware and the database, never added to the list. The controller must be online to remove the hardware copy.
        </p>
      </Modal>

      <Modal
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title="Clear all RFID cards?"
        description="Every card UID is deleted from the controller's local allow-list, and every card record is removed from the website. This cannot be undone."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setClearOpen(false)} disabled={clearBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmClear()} loading={clearBusy}>
              Delete all cards
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {data.rfidCards.length} card{data.rfidCards.length === 1 ? '' : 's'} will be deleted. The controller
          must be online.
        </p>
      </Modal>
    </div>
  );
}

function AddRfidModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const data = useData();
  const toast = useToast();
  const [mode, setMode] = useState<'read' | 'manual'>('read');
  const [deviceId, setDeviceId] = useState('');
  const [label, setLabel] = useState('');
  const [uid, setUid] = useState('');
  const [assignedUserId, setAssignedUserId] = useState('');
  const [role, setRole] = useState<CredentialRole>('tenant');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<EnrollmentOutcome | null>(null);
  // The command the server queued for the running card read, if any.
  const pendingCommand = useRef<string | null>(null);

  const eligible = data.devices.filter((device) => device.capabilities.rfidEnrollment);
  const online = eligible.filter((device) => device.status === 'online');
  const device = data.devices.find((item) => item.deviceId === (deviceId || online[0]?.deviceId));
  // Accounts plus people created through "Add user" (tenancy only, no profile
  // yet) so the picker no longer shows the owner alone.
  const people = useMemo(() => credentialPeople(data.users, data.tenants), [data.users, data.tenants]);

  const close = () => {
    // Closing the dialog also stops the controller: the queued enrollment is
    // cancelled, so the OLED leaves ENROLL MODE within a beat instead of
    // waiting for its 90 second fallback timeout.
    if (pendingCommand.current) void cancelEnrollment(pendingCommand.current);
    pendingCommand.current = null;
    setLabel('');
    setUid('');
    setAssignedUserId('');
    setRole('tenant');
    setOutcome(null);
    setError(null);
    setMode('read');
    onClose();
  };

  // Choosing an existing person fills the form instead of retyping details that
  // already exist in Users.
  const pickUser = (item: CredentialPerson) => {
    setAssignedUserId(item.id);
    setRole(item.role);
    setLabel(item.name);
  };

  const duplicate = (candidate: string) =>
    data.rfidCards.find((card) => normalizeUid(card.uid) === normalizeUid(candidate));

  const persist = async (candidateUid: string, source: RfidCard['source'], simulated: boolean) => {
    if (!device) throw new Error('Select a controller first.');
    const existing = duplicate(candidateUid);
    if (existing) throw new Error(`This UID is already registered as “${existing.label}”.`);
    const assigned = people.find((item) => item.id === assignedUserId);
    const normalizedUid = normalizeUid(candidateUid);
    const card: RfidCard = {
      // Matches card_<UID> used by the controller inventory import, so a card
      // read/enrolled from the website cannot appear twice.
      cardId: `card_${normalizedUid}`,
      uid: normalizedUid,
      label: label.trim() || `Card ${candidateUid}`,
      assignedUserId: assigned?.id ?? null,
      assignedName: assigned?.name ?? 'Unassigned',
      role: assigned?.role ?? role,
      entranceId: device.entranceId,
      registeredAt: new Date().toISOString(),
      enabled: true,
      source: simulated ? 'demo' : source,
    };
    // Linking at creation time still obeys the person's live status: a revoked
    // account or a switched-off RFID method creates the record disabled.
    if (assigned) {
      const access = credentialPersonAccess(
        assigned,
        data.users,
        data.tenants,
        data.rfidCards,
        data.fingerprintRecords,
        'rfid',
      );
      // Only a revoked person blocks a NEW card. `methodEnabled` is inferred
      // from the person's other credential rows, so using it here made every
      // new card disabled after one older card had been revoked: the card was
      // read and logged, but never entered allowedCards and the door refused
      // it. Adding a credential is an explicit grant; the method switch in
      // Users follows the live rows afterwards.
      if (!access.active) {
        card.enabled = false;
        card.suspendedForAccess = true;
      }
    }
    await data.saveRfidCard(card);
    return card;
  };

  const startRead = async () => {
    setError(null);
    if (!device) {
      setError('Select a controller first.');
      return;
    }
    setBusy(true);
    try {
      const result = await data.startEnrollment(
        device.deviceId,
        'rfid',
        label.trim() || 'RFID card',
        (commandId) => {
          pendingCommand.current = commandId;
        },
      );
      setOutcome(result);
      if (result.ok) pendingCommand.current = null;
      if (!result.ok) {
        toast.error('Card read not completed', result.message);
        return;
      }
      if (!result.uid) {
        setError('The controller reported success without a UID. No record was created.');
        return;
      }
      const card = await persist(result.uid, 'device', result.simulated);
      toast.success(
        'Card registered',
        `${card.uid} · ${result.simulated ? 'demo read, no hardware scanned' : 'read by the controller'}.`,
      );
      // Close on its own after a short confirmation; the record is already in
      // the list, so leaving the dialog open only blocks the next action.
      window.setTimeout(close, 1200);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Card read failed.';
      setError(message);
      toast.error('Could not register card', message);
    } finally {
      setBusy(false);
    }
  };

  const saveManual = async () => {
    setError(null);
    if (!UID_PATTERN.test(uid.trim())) {
      setError('Enter a UID of 4–32 characters (hex, letters, digits, : or -).');
      return;
    }
    if (!device) {
      setError('Select the entrance controller this card belongs to.');
      return;
    }
    setBusy(true);
    try {
      const card = await persist(uid.trim(), 'manual', false);
      toast.success('Card record created', `${card.uid} must still be added to the controller's local allow-list.`);
      close();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not create the card record.';
      setError(message);
      toast.error('Could not create card', message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Add RFID Card"
      description="Read a card through the controller, or record a UID you already know."
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          {mode === 'read' ? (
            <Button onClick={() => void startRead()} loading={busy} disabled={!device || Boolean(outcome?.ok)}>
              {busy ? 'Waiting for card…' : 'Start card read'}
            </Button>
          ) : (
            <Button onClick={() => void saveManual()} loading={busy}>
              Create card record
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <Segmented
          ariaLabel="Card entry method"
          value={mode}
          onChange={(next) => {
            setMode(next);
            setOutcome(null);
            setError(null);
          }}
          options={[
            { value: 'read', label: 'Read via controller' },
            { value: 'manual', label: 'Enter UID manually' },
          ]}
        />

        {mode === 'read' && online.length === 0 && (
          <Alert tone="warning" title="No controller online">
            A card read requires the ESP32 RC522 reader. You can still record a known UID manually, but the
            controller allow-list has to be updated separately.
          </Alert>
        )}

        <Field label="Entrance controller" htmlFor="rfid-device">
          <Select
            id="rfid-device"
            value={device?.deviceId ?? ''}
            onChange={(event) => setDeviceId(event.target.value)}
            disabled={Boolean(outcome?.ok)}
          >
            <option value="">Select a controller…</option>
            {eligible.map((item) => (
              <option key={item.deviceId} value={item.deviceId} disabled={mode === 'read' && item.status !== 'online'}>
                {item.deviceName} {item.status === 'online' ? '' : '(offline)'}
              </option>
            ))}
          </Select>
        </Field>

        {mode === 'manual' && (
          <Field label="Card UID" htmlFor="rfid-uid" hint="Exactly as printed by the reader, e.g. 04:A2:1B:9C or UID-2101.">
            <Input
              id="rfid-uid"
              value={uid}
              onChange={(event) => setUid(event.target.value)}
              placeholder="04:A2:1B:9C"
              className="font-mono uppercase"
              autoCapitalize="characters"
            />
          </Field>
        )}

        <Field
          label="Card label"
          htmlFor="rfid-label"
          hint="Any name you choose — shown in credential lists and Access Logs"
        >
          <Input
            id="rfid-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="Tenant Two Card"
            disabled={Boolean(outcome?.ok)}
          />
        </Field>

        <details className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
          <summary className="cursor-pointer select-none text-[12px] font-semibold text-navy-800">
            Added users ({people.length}) — pick one to auto-fill
          </summary>
          <p className="mt-1 text-[11px] leading-relaxed text-navy-400">
            Selecting a person fills their account, name and category below. The label stays editable.
          </p>
          <div className="mt-2 grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
            {people.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={Boolean(outcome?.ok)}
                onClick={() => pickUser(item)}
                className={`flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                  assignedUserId === item.id
                    ? 'border-emerald-300/40 bg-emerald-400/10'
                    : 'border-white/10 bg-[#0f1622]/60 enabled:hover:border-emerald-300/30'
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[12px] font-medium text-navy-800">
                    {item.name}
                  </span>
                  <span className="block truncate text-[10px] text-navy-400">
                    {item.email || ROLE_SHORT[item.role]}
                  </span>
                </span>
                <span className="shrink-0 rounded-full border border-white/10 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-navy-400">
                  {ROLE_SHORT[item.role]}
                </span>
              </button>
            ))}
            {people.length === 0 && (
              <p className="text-[11.5px] text-navy-400">No users yet. Add one in Users first.</p>
            )}
          </div>
        </details>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Assign to user" htmlFor="rfid-user" optional>
            <Select
              id="rfid-user"
              value={assignedUserId}
              onChange={(event) => {
                const value = event.target.value;
                setAssignedUserId(value);
                const picked = people.find((item) => item.id === value);
                if (picked) {
                  setRole(picked.role);
                  setLabel(picked.name);
                }
              }}
              disabled={Boolean(outcome?.ok)}
            >
              <option value="">Unassigned (unknown card)</option>
              {people.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {ROLE_SHORT[item.role]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Category" htmlFor="rfid-role">
            <Select
              id="rfid-role"
              value={role}
              onChange={(event) => setRole(event.target.value as Role)}
              disabled={Boolean(assignedUserId) || Boolean(outcome?.ok)}
            >
              {ROLES.map((item) => (
                <option key={item} value={item}>
                  {ROLE_SHORT[item]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {busy && mode === 'read' && (
          <div className="flex items-center gap-2.5 rounded-xl border border-brand-100 bg-emerald-400/10 px-3.5 py-3 text-[12.5px] text-brand-800">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-emerald-300/30 border-t-brand-600" />
            Waiting for the controller to report the card UID…
          </div>
        )}

        {outcome && (
          <Alert
            tone={outcome.ok ? (outcome.simulated ? 'warning' : 'success') : 'danger'}
            title={
              outcome.ok
                ? outcome.simulated
                  ? 'Demo card read simulated'
                  : 'Card read confirmed'
                : 'Card read failed'
            }
          >
            {outcome.message}
            {outcome.uid && <p className="mt-1 font-mono text-[12px]">{outcome.uid}</p>}
          </Alert>
        )}

        {error && <Alert tone="danger">{error}</Alert>}

        <p className="text-[11.5px] leading-relaxed text-navy-400">
          Duplicate UIDs are rejected. A manually entered card is stored in the backend immediately, but the
          controller's offline allow-list still has to receive the UID through a firmware sync.
        </p>
      </div>
    </Modal>
  );
}

function EditRfidModal({ card, onClose }: { card: RfidCard | null; onClose: () => void }) {
  const data = useData();
  const toast = useToast();
  const people = useMemo(() => credentialPeople(data.users, data.tenants), [data.users, data.tenants]);
  const [draft, setDraft] = useState<RfidCard | null>(card);
  const [initialised, setInitialised] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const access = useMemo(() => {
    if (!draft?.assignedUserId) return null;
    const person = people.find((item) => item.id === draft.assignedUserId);
    if (!person) return null;
    return credentialPersonAccess(
      person,
      data.users,
      data.tenants,
      data.rfidCards,
      data.fingerprintRecords,
      'rfid',
      draft.cardId,
    );
  }, [draft, people, data.users, data.tenants, data.rfidCards, data.fingerprintRecords]);

  if (card && initialised !== card.cardId) {
    setInitialised(card.cardId);
    setDraft({ ...card });
  }

  const save = async () => {
    if (!draft) return;
    if (!draft.label.trim()) {
      toast.error('Label is required');
      return;
    }
    setBusy(true);
    try {
      const assigned = people.find((item) => item.id === draft.assignedUserId);
      // Same rule as the fingerprint editor: revoked access or a switched-off
      // RFID method keeps the card disabled instead of silently granting entry.
      // A revoked person forces the record off. Another disabled credential of
      // the same person must not: that would silently revoke a permitted card
      // the administrator is editing.
      const forcedOff = Boolean(access && !access.active);
      const enabled = forcedOff ? false : draft.enabled;
      await data.saveRfidCard({
        ...draft,
        label: draft.label.trim(),
        assignedName: assigned?.name ?? draft.assignedName ?? 'Unassigned',
        role: assigned?.role ?? draft.role,
        enabled,
        suspendedForAccess: forcedOff
          ? true
          : enabled
            ? false
            : draft.suspendedForAccess,
      });
      toast.success(
        forcedOff ? 'Card saved as disabled' : 'Card updated',
        forcedOff ? access?.detail : 'Changes apply to future access decisions.',
      );
      onClose();
    } catch (err) {
      toast.error('Could not update card', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  if (!draft) return null;

  const accessFor = (person: CredentialPerson) =>
    credentialPersonAccess(
      person,
      data.users,
      data.tenants,
      data.rfidCards,
      data.fingerprintRecords,
      'rfid',
      draft.cardId,
    );

  const linkPerson = (person: CredentialPerson) => {
    const state = accessFor(person);
    const blocked = !state.active;
    setDraft((prev) => {
      if (!prev) return prev;
      const keepLabel =
        Boolean(prev.label.trim()) && !isAutoCredentialLabel('rfid', prev.label);
      return {
        ...prev,
        assignedUserId: person.id,
        assignedName: person.name,
        role: person.role,
        label: keepLabel ? prev.label : person.name,
        enabled: !blocked,
        suspendedForAccess: blocked,
      };
    });
  };

  return (
    <Modal
      open={Boolean(card)}
      onClose={onClose}
      title="Edit RFID card"
      description={draft.uid}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void save()} loading={busy}>
            Save changes
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Card label" htmlFor="edit-rfid-label">
          <Input
            id="edit-rfid-label"
            value={draft.label}
            onChange={(event) => setDraft({ ...draft, label: event.target.value })}
          />
        </Field>
        <CredentialUserPicker
          people={people}
          selectedId={draft.assignedUserId}
          method="rfid"
          accessFor={accessFor}
          onSelect={linkPerson}
          disabled={busy}
        />

        {access && (
          <Alert
            tone={access.active && access.methodEnabled ? 'success' : 'warning'}
            title={access.label}
          >
            {access.detail}
          </Alert>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Assigned to" htmlFor="edit-rfid-user">
            <Select
              id="edit-rfid-user"
              value={draft.assignedUserId ?? ''}
              onChange={(event) => {
                const value = event.target.value;
                if (!value) {
                  setDraft({ ...draft, assignedUserId: null });
                  return;
                }
                const person = people.find((item) => item.id === value);
                if (person) linkPerson(person);
              }}
            >
              <option value="">Unassigned</option>
              {people.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {ROLE_SHORT[item.role]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Entrance" htmlFor="edit-rfid-entrance">
            <Select
              id="edit-rfid-entrance"
              value={draft.entranceId}
              onChange={(event) => setDraft({ ...draft, entranceId: event.target.value })}
            >
              {data.entrances.map((entrance) => (
                <option key={entrance.entranceId} value={entrance.entranceId}>
                  {entrance.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label="Category" htmlFor="edit-rfid-role">
          <Select
            id="edit-rfid-role"
            value={draft.role}
            onChange={(event) => setDraft({ ...draft, role: event.target.value as CredentialRole })}
          >
            {ROLES.map((item) => (
              <option key={item} value={item}>
                {ROLE_SHORT[item]}
              </option>
            ))}
            <option value="unknown">Unknown</option>
          </Select>
        </Field>
        <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
          <Toggle
            checked={draft.enabled}
            onChange={(next) => setDraft({ ...draft, enabled: next })}
            label="Card enabled"
            description="Disabled cards are denied at the controller. The offline allow-list is updated by the next sync."
          />
        </div>
        <p className="text-[11.5px] text-navy-400">
          Registered {formatDate(draft.registeredAt)} · source {draft.source}
        </p>
      </div>
    </Modal>
  );
}
