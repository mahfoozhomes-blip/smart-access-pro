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
  type CredentialPerson,
} from '../lib/credentials';
import { formatDate } from '../lib/format';
import { ROLES, ROLE_SHORT } from '../lib/permissions';
import type { CredentialRole, FingerprintRecord, Role } from '../lib/types';
import { cancelEnrollment } from '../services/unlockService';
import type { EnrollmentOutcome } from '../services/unlockService';
import { useAuth, useData } from '../state/AppProvider';

const FILTERS: { value: 'all' | 'enabled' | 'disabled'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'enabled', label: 'Active' },
  { value: 'disabled', label: 'Disabled' },
];

function roleLabel(role: CredentialRole) {
  return role === 'unknown' ? 'Unknown' : ROLE_SHORT[role];
}

function recordCode(record: FingerprintRecord) {
  return `FP${String(record.sensorTemplateId).padStart(3, '0')}`;
}

export function Fingerprints() {
  const data = useData();
  const { demoMode } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();
  const [addOpen, setAddOpen] = useState(params.get('new') === '1');
  const [editing, setEditing] = useState<FingerprintRecord | null>(null);
  const [deleting, setDeleting] = useState<FingerprintRecord | null>(null);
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

  const validAssigneeIds = useMemo(
    () => new Set([...data.users.map((account) => account.uid), ...data.tenants.map((tenant) => tenant.tenantId)]),
    [data.users, data.tenants],
  );
  const records = useMemo(() => {
    const term = query.trim().toLowerCase();
    return data.fingerprintRecords
      .filter((record) => {
        if (record.assignedUserId && !validAssigneeIds.has(record.assignedUserId)) return false;
        if (status === 'enabled' && !record.enabled) return false;
        if (status === 'disabled' && record.enabled) return false;
        if (!term) return true;
        return `${record.label} ${record.assignedName} ${record.sensorTemplateId}`
          .toLowerCase()
          .includes(term);
      })
      .sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
  }, [data.fingerprintRecords, query, status, validAssigneeIds]);

  // A filter change defines a new working set, so a selection from the previous
  // view must not survive and delete hidden rows.
  useEffect(() => {
    setSelectedIds(new Set());
    setBulkDeleteOpen(false);
  }, [query, status]);

  const selectedRecords = useMemo(
    () => records.filter((record) => selectedIds.has(record.recordId)),
    [records, selectedIds],
  );
  const allSelected = records.length > 0 && selectedRecords.length === records.length;
  const someSelected = selectedRecords.length > 0 && !allSelected;

  const toggleOne = (recordId: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(recordId)) next.delete(recordId);
      else next.add(recordId);
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      const everySelected = records.length > 0 && records.every((record) => next.has(record.recordId));
      if (everySelected) {
        for (const record of records) next.delete(record.recordId);
      } else {
        for (const record of records) next.add(record.recordId);
      }
      return next;
    });
  };

  const toggle = async (record: FingerprintRecord) => {
    try {
      await data.saveFingerprint({ ...record, enabled: !record.enabled });
      toast.success(
        record.enabled ? 'Fingerprint disabled' : 'Fingerprint enabled',
        `${record.label} — ${record.enabled ? 'access blocked' : 'access restored'} at the controller within one heartbeat.`,
      );
    } catch (err) {
      toast.error('Update failed', err instanceof Error ? err.message : undefined);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    // Close immediately and let the optimistic removal hide the row. Several
    // rows can then be deleted back-to-back while the service queue talks to
    // the controller one at a time.
    const target = deleting;
    setDeleting(null);
    setDeleteBusy(true);
    try {
      const result = await data.removeFingerprint(target);
      if (!result.ok) {
        toast.error('Fingerprint not deleted', result.message);
        return;
      }
      toast.success('Fingerprint deleted', result.message);
    } catch (err) {
      toast.error('Could not remove record', err instanceof Error ? err.message : undefined);
    } finally {
      setDeleteBusy(false);
    }
  };

  const bulkDelete = async () => {
    if (selectedRecords.length === 0 || bulkDeleteBusy) return;
    setBulkDeleteBusy(true);
    // Reuse the single-record service per row so the controller queue, tombstones
    // and rollback behave exactly as a manual delete.
    const targets = selectedRecords;
    const failed = new Set<string>();
    let lastMessage: string | undefined;
    try {
      for (const record of targets) {
        try {
          const result = await data.removeFingerprint(record);
          if (!result.ok) {
            failed.add(record.recordId);
            lastMessage = result.message;
          }
        } catch (err) {
          failed.add(record.recordId);
          lastMessage = err instanceof Error ? err.message : undefined;
        }
      }
      const deleted = targets.length - failed.size;
      // Keep only rows that failed selected, so they can be retried.
      setSelectedIds(failed);
      setBulkDeleteOpen(false);
      if (failed.size === 0) {
        toast.success(
          'Fingerprints deleted',
          `${deleted} record${deleted === 1 ? '' : 's'} deleted from the sensor and the website.`,
        );
      } else {
        toast.error(
          'Some fingerprints were not deleted',
          `${deleted} of ${targets.length} records were deleted.${lastMessage ? ` ${lastMessage}` : ''}`,
        );
      }
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  const confirmClear = async () => {
    setClearBusy(true);
    try {
      const result = await data.clearFingerprints();
      if (!result.ok) {
        toast.error('Fingerprints not cleared', result.message);
        return;
      }
      toast.success('All fingerprints cleared', result.message);
      setClearOpen(false);
    } catch (err) {
      toast.error('Could not clear fingerprints', err instanceof Error ? err.message : undefined);
    } finally {
      setClearBusy(false);
    }
  };

  const confirmReconcile = async () => {
    setReconcileBusy(true);
    try {
      const result = await data.reconcileFingerprints();
      if (!result.ok) toast.error('Fingerprints not reconciled', result.message);
      else toast.success('Fingerprints reconciled', result.message);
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
        title="Manage Fingerprints"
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
              Reconcile fingerprint sensor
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
              Add Fingerprint
            </Button>
          </div>
        }
      />

      <div className="mx-auto max-w-[860px]">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {FILTERS.map((filter) => {
            const count =
              filter.value === 'all'
                ? data.fingerprintRecords.filter((record) => !record.assignedUserId || validAssigneeIds.has(record.assignedUserId)).length
                : data.fingerprintRecords.filter((record) =>
                    (!record.assignedUserId || validAssigneeIds.has(record.assignedUserId)) &&
                    (filter.value === 'enabled' ? record.enabled : !record.enabled),
                  ).length;
            return (
              <button
                key={filter.value}
                type="button"
                aria-pressed={status === filter.value}
                onClick={() => setStatus(filter.value)}
                className={
                  status === filter.value
                    ? 'rounded-full bg-brand-600 px-3.5 py-1.5 text-[12px] font-semibold text-white'
                    : 'rounded-full border border-white/10 bg-[#1b2536] px-3.5 py-1.5 text-[12px] font-medium text-navy-600 hover:border-emerald-300/30'
                }
              >
                {filter.label} <span className="opacity-60">{count}</span>
              </button>
            );
          })}
          <div className="relative ml-auto w-full sm:w-60">
            <Icon
              name="search"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy-300"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search records…"
              aria-label="Search fingerprint records"
              className="h-10 pl-9"
            />
          </div>
        </div>

        <Card>
          {records.length === 0 ? (
            <div className="px-5 py-14 text-center">
              <IconTile icon="fingerprint" tone="brand" size="lg" className="mx-auto rounded-full" />
              <p className="mt-3 text-[13.5px] font-semibold text-navy-800">No fingerprint records</p>
              <p className="mx-auto mt-1 max-w-sm text-[12px] leading-relaxed text-navy-500">
                Enrolment requires the ESP32 and R307S to be online. Existing fingerprints keep working at
                the door even if this list is empty.
              </p>
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                <Button icon="plus" onClick={() => setAddOpen(true)}>
                  Add Fingerprint
                </Button>
                <Button
                  variant="secondary"
                  icon="refresh"
                  onClick={() => setReconcileOpen(true)}
                  className="w-full justify-center whitespace-nowrap sm:w-auto"
                >
                  Reconcile fingerprint sensor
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
                  label="Select all fingerprint records"
                />
                <span className="text-[12px] font-medium text-navy-600">Select all</span>
                <span className="mono text-[10.5px] uppercase tracking-[0.1em] text-navy-400">
                  {records.length} {records.length === 1 ? 'record' : 'records'}
                </span>
                <div className="ml-auto flex items-center gap-2">
                  {selectedRecords.length > 0 && (
                    <span className="text-[11.5px] font-medium text-navy-500">
                      {selectedRecords.length} selected
                    </span>
                  )}
                  <Button
                    variant="danger"
                    size="sm"
                    icon="trash"
                    disabled={selectedRecords.length === 0 || bulkDeleteBusy}
                    onClick={() => setBulkDeleteOpen(true)}
                  >
                    Delete{selectedRecords.length > 0 ? ` (${selectedRecords.length})` : ''}
                  </Button>
                </div>
              </div>
              <ul className="divide-y divide-white/[0.07]">
                {records.map((record) => (
                  <li key={record.recordId} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(record.recordId)}
                      onChange={() => toggleOne(record.recordId)}
                      aria-label={`Select ${record.label}`}
                      className="h-4 w-4 shrink-0 cursor-pointer rounded border-navy-300 accent-brand-600"
                    />
                    <IconTile icon="fingerprint" tone="brand" className="rounded-full" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13.5px] font-semibold text-navy-900">
                      {record.assignedName && record.assignedName !== 'Unassigned'
                        ? record.assignedName
                        : record.label}
                    </p>
                    <p className="truncate text-[11.5px] text-navy-400">
                      ID: {recordCode(record)} · {roleLabel(record.role)}
                      {record.source === 'demo' && ' · demo'}
                    </p>
                  </div>
                  <Badge tone={record.enabled ? 'success' : 'danger'}>
                    {record.enabled ? 'Active' : 'Disabled'}
                  </Badge>
                  <ActionMenu
                    label={`Actions for ${record.label}`}
                    items={[
                      {
                        label: 'Rename / link user',
                        icon: 'edit',
                        onSelect: () => setEditing(record),
                      },
                      {
                        label: record.enabled ? 'Disable' : 'Enable',
                        icon: 'power',
                        onSelect: () => void toggle(record),
                      },
                      {
                        label: 'Remove',
                        icon: 'trash',
                        tone: 'danger',
                        onSelect: () => setDeleting(record),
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
            This page stores a label, the assigned person, the sensor slot and the registration date. Fingerprint
            slots already saved on the controller are imported automatically. Deleting a record removes the
            template from the R307S sensor as well; the biometric template never leaves the sensor.
          </p>
        </div>
      </div>

      <AddFingerprintModal open={addOpen} onClose={() => setAddOpen(false)} />
      <EditFingerprintModal record={editing} onClose={() => setEditing(null)} />

      <Modal
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        title="Delete fingerprint?"
        description="The controller deletes the template from the R307S sensor first; the website record is removed only after the controller confirms."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)} disabled={deleteBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()} loading={deleteBusy}>
              Delete from sensor
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {deleting?.label} · sensor slot {deleting?.sensorTemplateId}
        </p>
      </Modal>

      <ConfirmDialog
        open={bulkDeleteOpen}
        title={`Delete ${selectedRecords.length} fingerprint record${selectedRecords.length === 1 ? '' : 's'}?`}
        description="Each selected template is deleted from the R307S sensor first, and its website record is removed only after the controller confirms. The controller must be online. This cannot be undone."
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
        title="Reconcile fingerprint sensor?"
        description="Ghost, stale, orphan and duplicate templates are permanently deleted from the R307S sensor and the database; valid active fingerprints are kept."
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
          {data.fingerprintRecords.length} database record{data.fingerprintRecords.length === 1 ? '' : 's'} will be checked against the sensor. Ghost templates are deleted from the hardware and the database, never added to the list. The controller must be online to remove the hardware copy.
        </p>
      </Modal>

      <Modal
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title="Clear all fingerprints?"
        description="Every fingerprint template is deleted from the R307S sensor, and every fingerprint record is removed from the website. This cannot be undone."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setClearOpen(false)} disabled={clearBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmClear()} loading={clearBusy}>
              Delete all fingerprints
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {data.fingerprintRecords.length} database record{data.fingerprintRecords.length === 1 ? '' : 's'} plus any leftover templates in the R307S sensor will be
          deleted. The controller must be online.
        </p>
      </Modal>
    </div>
  );
}

function AddFingerprintModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const data = useData();
  const { user } = useAuth();
  const toast = useToast();
  const [deviceId, setDeviceId] = useState('');
  const [label, setLabel] = useState('');
  const [assignedUserId, setAssignedUserId] = useState('');
  const [role, setRole] = useState<CredentialRole>('tenant');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<EnrollmentOutcome | null>(null);
  // The command the server queued for the running enrollment, if any.
  const pendingCommand = useRef<string | null>(null);

  const eligibleDevices = data.devices.filter((device) => device.capabilities.fingerprintEnrollment);
  const onlineDevices = eligibleDevices.filter((device) => device.status === 'online');
  const device = data.devices.find((item) => item.deviceId === (deviceId || onlineDevices[0]?.deviceId));
  // Accounts plus people created through "Add user" (a tenancy without a
  // claimed sign-in profile). The owner alone used to be listed here.
  const people = useMemo(() => credentialPeople(data.users, data.tenants), [data.users, data.tenants]);

  const reset = () => {
    setLabel('');
    setAssignedUserId('');
    setRole('tenant');
    setOutcome(null);
    setError(null);
  };

  const close = () => {
    // Closing the dialog also stops the controller: the queued enrollment is
    // cancelled, so the OLED leaves ENROLL MODE within a beat instead of
    // waiting for its 90 second fallback timeout.
    if (pendingCommand.current) void cancelEnrollment(pendingCommand.current);
    pendingCommand.current = null;
    reset();
    onClose();
  };

  // Choosing an existing person fills the form instead of asking the admin to
  // retype a name and category that already exist in Users.
  const pickUser = (item: CredentialPerson) => {
    setAssignedUserId(item.id);
    setRole(item.role);
    setLabel(item.name);
  };

  const start = async () => {
    setError(null);
    if (!label.trim()) {
      setError('Give this fingerprint a recognisable label.');
      return;
    }
    if (!device) {
      setError('Select a controller first.');
      return;
    }
    setBusy(true);
    setOutcome(null);
    try {
      const result = await data.startEnrollment(
        device.deviceId,
        'fingerprint',
        label.trim(),
        (commandId) => {
          pendingCommand.current = commandId;
        },
      );
      setOutcome(result);
      if (result.ok) pendingCommand.current = null;
      if (!result.ok) {
        toast.error('Enrollment not completed', result.message);
        return;
      }
      const nextSlot = Math.max(0, ...data.fingerprintRecords.map((record) => record.sensorTemplateId)) + 1;
      const sensorTemplateId = result.sensorTemplateId ?? nextSlot;
      const assigned = people.find((item) => item.id === assignedUserId);
      const record: FingerprintRecord = {
        // Same deterministic ID the heartbeat uses when it imports controller
        // inventory. Both writers now target one row instead of creating two.
        recordId: `fp_${device.deviceId.replace(/[^a-zA-Z0-9]/g, '')}_${sensorTemplateId}`,
        sensorTemplateId,
        label: label.trim(),
        assignedUserId: assigned?.id ?? null,
        assignedName: assigned?.name ?? 'Unassigned',
        role: assigned?.role ?? role,
        entranceId: device.entranceId,
        registeredAt: new Date().toISOString(),
        enabled: true,
        source: result.simulated ? 'demo' : 'device',
      };
      // A credential must never be created enabled for a revoked person or a
      // method that is switched off for them.
      if (assigned) {
        const access = credentialPersonAccess(
          assigned,
          data.users,
          data.tenants,
          data.rfidCards,
          data.fingerprintRecords,
          'fingerprint',
        );
        // Only a revoked person blocks a NEW fingerprint. `methodEnabled` is
        // inferred from the person's other rows, so using it here made a fresh
        // enrolment disabled whenever an older fingerprint had been revoked —
        // it then never reached allowedFingerprints and the sensor refused it.
        if (!access.active) {
          record.enabled = false;
          record.suspendedForAccess = true;
        }
      }
      await data.saveFingerprint(record);
      toast.success(
        'Fingerprint record created',
        result.simulated ? 'Demo metadata only — no real template exists.' : 'Metadata saved; template stays on the sensor.',
      );
      // Auto-close after a brief confirmation so the dialog cannot linger.
      window.setTimeout(close, 1400);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Enrollment failed.';
      setError(message);
      toast.error('Enrollment failed', message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Add Fingerprint"
      description="The admin starts enrolment; the controller captures the finger and stores the template locally."
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            {outcome?.ok ? 'Done' : 'Cancel'}
          </Button>
          <Button onClick={() => void start()} loading={busy} disabled={!device || Boolean(outcome?.ok)}>
            {busy ? 'Waiting for controller…' : 'Start enrollment'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {onlineDevices.length === 0 && (
          <Alert tone="warning" title="No controller online">
            Fingerprint enrolment needs an online ESP32 with fingerprint support. Local fingerprint access at
            the door keeps working, but new enrolments cannot start.
          </Alert>
        )}

        <Field label="Controller" htmlFor="fp-device">
          <Select
            id="fp-device"
            value={device?.deviceId ?? ''}
            onChange={(event) => setDeviceId(event.target.value)}
            disabled={Boolean(outcome?.ok)}
          >
            <option value="">Select a controller…</option>
            {eligibleDevices.map((item) => (
              <option key={item.deviceId} value={item.deviceId} disabled={item.status !== 'online'}>
                {item.deviceName} {item.status === 'online' ? '' : '(offline)'}
              </option>
            ))}
          </Select>
        </Field>

        <Field
          label="Record label"
          htmlFor="fp-label"
          hint="Any name you choose — shown in credential lists and Access Logs"
        >
          <Input
            id="fp-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="FP-005 — Tenant Two"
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
          <Field label="Assign to user" htmlFor="fp-user" optional>
            <Select
              id="fp-user"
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
              <option value="">Unassigned</option>
              {people.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {ROLE_SHORT[item.role]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Category" htmlFor="fp-role">
            <Select
              id="fp-role"
              value={role}
              onChange={(event) => setRole(event.target.value as Role)}
              disabled={Boolean(outcome?.ok) || Boolean(assignedUserId)}
            >
              {ROLES.map((item) => (
                <option key={item} value={item}>
                  {ROLE_SHORT[item]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
          <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">
            Device workflow
          </p>
          <ol className="space-y-1.5 text-[12px] text-navy-600">
            <li>1. Backend queues an enrolment request for the controller.</li>
            <li>2. ESP32 starts the R307S enrolment (place the finger twice).</li>
            <li>3. The sensor stores the template and returns its slot ID.</li>
            <li>4. Only the slot ID and label are saved here.</li>
          </ol>
        </div>

        {busy && (
          <div className="flex items-center gap-2.5 rounded-xl border border-brand-100 bg-emerald-400/10 px-3.5 py-3 text-[12.5px] text-brand-800">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-emerald-300/30 border-t-brand-600" />
            Enrolment request sent — waiting for the controller to report completion.
          </div>
        )}

        {outcome && (
          <Alert
            tone={outcome.ok ? (outcome.simulated ? 'warning' : 'success') : 'danger'}
            title={
              outcome.ok
                ? outcome.simulated
                  ? 'Demo enrollment simulated'
                  : 'Enrollment confirmed'
                : 'Enrollment failed'
            }
          >
            {outcome.message}
            {outcome.ok && (
              <p className="mt-1.5 text-[11.5px]">
                Sensor slot {outcome.sensorTemplateId ?? '—'} · record created by {user?.displayName ?? 'admin'}
              </p>
            )}
          </Alert>
        )}

        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </Modal>
  );
}

function EditFingerprintModal({ record, onClose }: { record: FingerprintRecord | null; onClose: () => void }) {
  const data = useData();
  const toast = useToast();
  const people = useMemo(() => credentialPeople(data.users, data.tenants), [data.users, data.tenants]);
  const [draft, setDraft] = useState<FingerprintRecord | null>(record);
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
      'fingerprint',
      draft.recordId,
    );
  }, [draft, people, data.users, data.tenants, data.rfidCards, data.fingerprintRecords]);

  if (record && initialised !== record.recordId) {
    setInitialised(record.recordId);
    setDraft({ ...record });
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
      // The linked person's live status decides whether this record may stay
      // enabled. Revoked access or a switched-off method saves it disabled so
      // the controller rejects it until the person is restored.
      // A revoked person forces the record off. A different disabled fingerprint
      // of the same person must not revoke this one while it is being edited.
      const forcedOff = Boolean(access && !access.active);
      const enabled = forcedOff ? false : draft.enabled;
      await data.saveFingerprint({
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
        forcedOff ? 'Record saved as disabled' : 'Record updated',
        forcedOff
          ? access?.detail
          : 'Only metadata changed — the stored template is untouched.',
      );
      onClose();
    } catch (err) {
      toast.error('Could not update record', err instanceof Error ? err.message : undefined);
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
      'fingerprint',
      draft.recordId,
    );

  const linkPerson = (person: CredentialPerson) => {
    const state = accessFor(person);
    const blocked = !state.active;
    setDraft((prev) => {
      if (!prev) return prev;
      // An administrator's custom label is kept; only a controller placeholder
      // is replaced by the person's name.
      const keepLabel =
        Boolean(prev.label.trim()) && !isAutoCredentialLabel('fingerprint', prev.label);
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
      open={Boolean(record)}
      onClose={onClose}
      title="Edit fingerprint record"
      description="Renaming or reassigning does not modify the biometric template."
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
        <Field label="Record label" htmlFor="edit-fp-label">
          <Input
            id="edit-fp-label"
            value={draft.label}
            onChange={(event) => setDraft({ ...draft, label: event.target.value })}
          />
        </Field>
        <CredentialUserPicker
          people={people}
          selectedId={draft.assignedUserId}
          method="fingerprint"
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
          <Field label="Assigned user" htmlFor="edit-fp-user">
            <Select
              id="edit-fp-user"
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
          <Field label="Entrance" htmlFor="edit-fp-entrance">
            <Select
              id="edit-fp-entrance"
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
        <Field label="Category" htmlFor="edit-fp-role">
          <Select
            id="edit-fp-role"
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
            label="Credential enabled"
            description="Disabled fingerprints are rejected by the backend policy; the controller allow-list must be synced for offline enforcement."
          />
        </div>
        <p className="text-[11.5px] text-navy-400">
          Sensor slot {draft.sensorTemplateId} · registered {formatDate(draft.registeredAt)}
        </p>
      </div>
    </Modal>
  );
}
