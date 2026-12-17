import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../components/Icon';
import {
  ActionMenu,
  Alert,
  Badge,
  Button,
  Card,
  CopyButton,
  Field,
  IconTile,
  Input,
  Modal,
  ScreenHeader,
  Select,
  useToast,
} from '../components/ui';
import { credentialPeople, type CredentialPerson } from '../lib/credentials';
import { ROLE_SHORT } from '../lib/permissions';
import type { ProximityCredential } from '../lib/types';
import {
  cancelProximityPairingLink,
  getProximityPairingLinkStatus,
  type ProximityPairingLinkStatus,
} from '../services/unlockService';
import { useAuth, useData } from '../state/AppProvider';

export function Proximity() {
  const data = useData();
  const { demoMode } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [addOpen, setAddOpen] = useState(false);
  const [deleting, setDeleting] = useState<ProximityCredential | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [reconcileBusy, setReconcileBusy] = useState(false);

  // List every enrolled phone. A credential whose assignee was deleted or
  // renamed must stay visible so an administrator can enable, disable or
  // remove it; filtering by current user IDs hid real enrolled phones.
  const records = useMemo(
    () =>
      [...data.proximityCredentials].sort((a, b) =>
        String(b.registeredAt ?? '').localeCompare(String(a.registeredAt ?? '')),
      ),
    [data.proximityCredentials],
  );

  const toggle = async (record: ProximityCredential) => {
    try {
      await data.saveProximity({ ...record, enabled: !record.enabled });
      toast.success(
        record.enabled ? 'Bluetooth proximity revoked' : 'Bluetooth proximity enabled',
        `${record.label} — ${record.enabled ? 'proximity auto-unlock is blocked.' : 'the phone can unlock at close range again.'}`,
      );
    } catch (err) {
      toast.error('Update failed', err instanceof Error ? err.message : undefined);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    const target = deleting;
    setDeleting(null);
    setDeleteBusy(true);
    try {
      const result = await data.removeProximity(target);
      if (!result.ok) {
        toast.error('Bluetooth pairing not deleted', result.message);
        return;
      }
      toast.success('Bluetooth pairing deleted', result.message);
    } catch (err) {
      toast.error('Could not remove pairing', err instanceof Error ? err.message : undefined);
    } finally {
      setDeleteBusy(false);
    }
  };

  const confirmClear = async () => {
    setClearBusy(true);
    try {
      const result = await data.clearProximity();
      if (!result.ok) {
        toast.error('Proximity not cleared', result.message);
        return;
      }
      toast.success('All Bluetooth proximity cleared', result.message);
      setClearOpen(false);
    } catch (err) {
      toast.error('Could not clear proximity', err instanceof Error ? err.message : undefined);
    } finally {
      setClearBusy(false);
    }
  };

  const confirmReconcile = async () => {
    setReconcileBusy(true);
    try {
      const result = await data.reconcileProximity();
      if (!result.ok) toast.error('Proximity not reconciled', result.message);
      else toast.success('Proximity reconciled', result.message);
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
        title="Manage Proximity"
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
              Reconcile Proximity
            </Button>
            <Button
              variant="secondary"
              icon="trash"
              onClick={() => setClearOpen(true)}
              className="w-full justify-center whitespace-nowrap sm:w-auto"
            >
              Clear all
            </Button>
            <Button
              icon="plus"
              onClick={() => setAddOpen(true)}
              className="w-full justify-center whitespace-nowrap sm:w-auto"
            >
              Start Bluetooth Pairing
            </Button>
          </div>
        }
      />

      <div className="mx-auto max-w-[860px]">
        <Card>
          {records.length === 0 ? (
            <div className="px-5 py-14 text-center">
              <IconTile icon="wifi" tone="brand" size="lg" className="mx-auto rounded-full" />
              <p className="mt-3 text-[13.5px] font-semibold text-navy-800">No Bluetooth phones paired</p>
              <p className="mx-auto mt-1 max-w-md text-[12px] leading-relaxed text-navy-500">
                Select a user and start pairing. The controller advertises for 90 seconds. Connect the phone
                once from its Bluetooth settings, and the phone is linked to that user.
              </p>
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                <Button icon="plus" onClick={() => setAddOpen(true)}>
                  Start Bluetooth Pairing
                </Button>
                <Button
                  variant="secondary"
                  icon="refresh"
                  onClick={() => setReconcileOpen(true)}
                >
                  Reconcile Proximity
                </Button>
              </div>
            </div>
          ) : (
            <ul className="divide-y divide-white/[0.07]">
              {records.map((record) => (
                <li key={record.proximityId} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                  <IconTile icon="wifi" tone="brand" className="rounded-full" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13.5px] font-semibold text-navy-900">
                      {record.assignedName && record.assignedName !== 'Unassigned'
                        ? record.assignedName
                        : record.label}
                    </p>
                    <p className="truncate text-[11.5px] text-navy-400">
                      {record.label} · {record.bleAddress}
                      {record.irk ? ' · IRK saved' : ' · IRK missing'} · {ROLE_SHORT[record.role === 'unknown' ? 'tenant' : record.role]}
                      {record.source === 'demo' && ' · demo'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void toggle(record)}
                    title={record.enabled ? 'Click to revoke proximity access' : 'Click to enable proximity access'}
                    className="shrink-0"
                  >
                    <Badge tone={record.enabled ? 'success' : 'danger'}>
                      {record.enabled ? 'Active' : 'Revoked'}
                    </Badge>
                  </button>
                  <ActionMenu
                    label={`Actions for ${record.label}`}
                    items={[
                      {
                        label: record.enabled ? 'Revoke' : 'Enable',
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
          )}
        </Card>

        <div className="mt-3 space-y-2">
          {demoMode && <Badge tone="demo">Demo records</Badge>}
          <p className="text-[11px] leading-relaxed text-navy-400">
            The ESP32-S3 scans for enrolled phones with an active proximity badge. When one advertisement
            is at or above the RSSI threshold, the door unlocks once and then waits for the cooldown. Leaving
            range clears presence; returning after the cooldown unlocks again. Revoked or unregistered phones
            are ignored. Fingerprint, RFID, camera and remote unlock are unchanged.
          </p>
        </div>
      </div>

      <PairProximityModal open={addOpen} onClose={() => setAddOpen(false)} />

      <Modal
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        title="Delete Bluetooth pairing?"
        description="The phone is removed from the website. The controller stops treating it as an enrolled proximity device on its next heartbeat."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)} disabled={deleteBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()} loading={deleteBusy}>
              Delete pairing
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {deleting?.assignedName} · {deleting?.bleAddress}
        </p>
      </Modal>

      <Modal
        open={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        title="Reconcile Proximity?"
        description="Ghost, stale, orphan and duplicate phones are permanently deleted from the controller and the database; valid active phones are kept."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setReconcileOpen(false)} disabled={reconcileBusy}>
              Cancel
            </Button>
            <Button onClick={() => void confirmReconcile()} loading={reconcileBusy}>
              Reconcile Proximity
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {data.proximityCredentials.length} database record{data.proximityCredentials.length === 1 ? '' : 's'} will be checked against the controller. Ghost phones are deleted from the hardware and the database. The controller must be online to remove the hardware copy.
        </p>
      </Modal>

      <Modal
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title="Clear all Bluetooth proximity pairings?"
        description="Every stored phone peer, IRK and BLE bond is deleted from the controller, and every proximity record is removed from the website. This cannot be undone."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setClearOpen(false)} disabled={clearBusy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmClear()} loading={clearBusy}>
              Delete all pairings
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-navy-600">
          {data.proximityCredentials.length} phone{data.proximityCredentials.length === 1 ? '' : 's'} will be deleted. Controllers are queued to erase their stored peers and bonds on the next heartbeat.
        </p>
      </Modal>
    </div>
  );
}

function PairProximityModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const data = useData();
  const toast = useToast();
  const [deviceId, setDeviceId] = useState('');
  const [assignedUserId, setAssignedUserId] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ linkId: string; token: string; expiresAt: string } | null>(null);
  const [linkStatus, setLinkStatus] = useState<ProximityPairingLinkStatus | null>(null);
  const [pairedInfo, setPairedInfo] = useState<{ assignedName: string; bleAddress: string } | null>(null);

  const eligibleDevices = data.devices.filter(
    (device) => device.capabilities.proximityEnrollment !== false,
  );
  const onlineDevices = eligibleDevices.filter((device) => device.status === 'online');
  const device = data.devices.find((item) => item.deviceId === (deviceId || onlineDevices[0]?.deviceId));
  const people = useMemo(() => credentialPeople(data.users, data.tenants), [data.users, data.tenants]);
  const selectedPerson = people.find((item) => item.id === assignedUserId);

  const reset = () => {
    setAssignedUserId('');
    setLabel('');
    setLink(null);
    setLinkStatus(null);
    setPairedInfo(null);
    setError(null);
  };

  const close = () => {
    reset();
    onClose();
  };

  const pickUser = (person: CredentialPerson) => {
    setAssignedUserId(person.id);
    setLabel(person.name);
  };

  useEffect(() => {
    if (!open || !link || pairedInfo) return;
    let cancelled = false;
    const check = async () => {
      if (link.linkId.startsWith('plink_demo_')) return;
      const status = await getProximityPairingLinkStatus(link.linkId);
      if (cancelled || !status) return;
      setLinkStatus(status);
      if (status.status === 'consumed') {
        setPairedInfo({
          assignedName: status.assignedName || selectedPerson?.name || 'The phone',
          bleAddress: status.bleAddress ?? '',
        });
        toast.success(
          'Bluetooth phone paired',
          `${status.assignedName || selectedPerson?.name || 'The phone'} is linked and proximity is active.`,
        );
        void data.refresh();
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // Poll only while this modal shows an active link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, link?.linkId, pairedInfo]);

  const start = async () => {
    setError(null);
    const person = people.find((item) => item.id === assignedUserId);
    if (!person) {
      setError('Select the user this phone belongs to.');
      return;
    }
    if (!device) {
      setError('Select a controller first.');
      return;
    }
    setBusy(true);
    try {
      const result = await data.createProximityLink(
        device.deviceId,
        label.trim() || person.name,
        person.id,
        person.name,
        person.role,
      );
      if (!result.ok || !result.linkId || !result.token || !result.expiresAt) {
        setError(result.message);
        toast.error('Pairing link not created', result.message);
        return;
      }
      setLink({ linkId: result.linkId, token: result.token, expiresAt: result.expiresAt });
      setPairedInfo(null);
      setLinkStatus(null);
      toast.success(
        'One-time pairing link ready',
        result.simulated ? result.message : 'Copy the link and send it to the tenant or owner.',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Pairing link failed.';
      setError(message);
      toast.error('Pairing link failed', message);
    } finally {
      setBusy(false);
    }
  };

  const cancelLink = async () => {
    if (!link) return;
    setCancelBusy(true);
    try {
      if (!link.linkId.startsWith('plink_demo_')) {
        await cancelProximityPairingLink(link.linkId);
      }
      toast.info('Pairing link cancelled');
      reset();
    } finally {
      setCancelBusy(false);
    }
  };

  const linkUrl = link ? `${window.location.origin}/pair/${encodeURIComponent(link.token)}` : '';

  return (
    <Modal
      open={open}
      onClose={close}
      title="Start Bluetooth Pairing"
      description="Create a one-time link. Send it to the tenant or owner. They open it on their phone and tap Connect. No portal login is needed."
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy || cancelBusy}>
            {pairedInfo ? 'Done' : 'Close'}
          </Button>
          {link && !pairedInfo ? (
            <Button variant="danger" onClick={() => void cancelLink()} loading={cancelBusy}>
              Cancel link
            </Button>
          ) : (
            <Button
              onClick={() => void start()}
              loading={busy}
              disabled={!device || Boolean(link)}
            >
              {busy ? 'Creating link…' : 'Create pairing link'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {onlineDevices.length === 0 && (
          <Alert tone="warning" title="No controller online">
            Bluetooth pairing needs an online ESP32-S3 with proximity firmware. Local RFID and fingerprint
            access still works.
          </Alert>
        )}

        <Field label="Controller" htmlFor="prox-device">
          <Select
            id="prox-device"
            value={device?.deviceId ?? ''}
            onChange={(event) => setDeviceId(event.target.value)}
            disabled={Boolean(link)}
          >
            <option value="">Select a controller…</option>
            {eligibleDevices.map((item) => (
              <option key={item.deviceId} value={item.deviceId} disabled={item.status !== 'online'}>
                {item.deviceName} {item.status === 'online' ? '' : '(offline)'}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Select user" htmlFor="prox-user" hint="Choose the person who owns this phone.">
          <Select
            id="prox-user"
            value={assignedUserId}
            onChange={(event) => {
              const value = event.target.value;
              setAssignedUserId(value);
              const picked = people.find((item) => item.id === value);
              if (picked) setLabel(picked.name);
            }}
            disabled={Boolean(link)}
          >
            <option value="">Select a user…</option>
            {people.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {ROLE_SHORT[item.role]}
              </option>
            ))}
          </Select>
        </Field>

        <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
          <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">
            Added users — pick one
          </p>
          <div className="grid max-h-36 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
            {people.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={Boolean(link)}
                onClick={() => pickUser(item)}
                className={`flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                  assignedUserId === item.id
                    ? 'border-emerald-300/40 bg-emerald-400/10'
                    : 'border-white/10 bg-[#0f1622]/60 enabled:hover:border-emerald-300/30'
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[12px] font-medium text-navy-800">{item.name}</span>
                  <span className="block truncate text-[10px] text-navy-400">
                    {item.email || ROLE_SHORT[item.role]}
                  </span>
                </span>
                <Icon name="wifi" className="h-3.5 w-3.5 shrink-0 text-navy-400" />
              </button>
            ))}
            {people.length === 0 && (
              <p className="text-[11.5px] text-navy-400">No users yet. Add one in Users first.</p>
            )}
          </div>
        </div>

        <Field label="Pairing label" htmlFor="prox-label" optional>
          <Input
            id="prox-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="Tenant One Phone"
            disabled={Boolean(link)}
          />
        </Field>

        {link && (
          <div className="space-y-3 rounded-xl border border-emerald-300/30 bg-emerald-400/10 p-3.5">
            <div>
              <p className="text-[12px] font-semibold text-navy-800">Share this one-time link</p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-navy-500">
                Send it to {selectedPerson?.name || 'the tenant'}. It works once and expires at{' '}
                {new Date(link.expiresAt).toLocaleTimeString()}.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Input readOnly value={linkUrl} aria-label="One-time pairing link" className="text-[11px]" />
              <CopyButton value={linkUrl} label="Copy link" />
            </div>
            {pairedInfo ? (
              <Alert tone="success" title="Bluetooth phone paired">
                {pairedInfo.assignedName} is linked and proximity is active.
                {pairedInfo.bleAddress ? ` Phone identifier: ${pairedInfo.bleAddress}.` : ''}
              </Alert>
            ) : (
              <Alert tone="info" title="Waiting for the phone">
                {linkStatus?.commandStatus === 'pending'
                  ? 'The controller is advertising for 90 seconds. The tenant must open the link and tap Connect in Chrome.'
                  : 'Open the link on the phone, then tap Connect in Chrome. The link starts the controller pairing window.'}
              </Alert>
            )}
          </div>
        )}

        <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
          <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">
            How pairing works
          </p>
          <ol className="space-y-1.5 text-[12px] text-navy-600">
            <li>1. Create a one-time link and send it to the tenant or owner.</li>
            <li>2. They open it in Chrome on their phone. No portal login is needed.</li>
            <li>3. The page opens a 90 second Bluetooth pairing window on the controller.</li>
            <li>4. They tap Connect and choose the lock in the browser list.</li>
            <li>5. The phone is saved to the selected user and the link stops working.</li>
          </ol>
        </div>

        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </Modal>
  );
}
