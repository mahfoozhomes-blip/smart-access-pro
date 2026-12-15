import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  IconTile,
  Input,
  ScreenHeader,
  Select,
  StatusPill,
  useToast,
} from '../components/ui';
import { downloadCsv, formatDateTime, relativeTime, toCsv } from '../lib/format';
import { ROLES, can, ROLE_SHORT } from '../lib/permissions';
import { visibleEvents } from '../lib/scope';
import type { AccessEvent, CredentialType, Role } from '../lib/types';
import { useAuth, useData } from '../state/AppProvider';

const PAGE_SIZE = 12;

type RangeKey = '7' | '10' | '15' | '20' | '25' | '28' | 'all' | 'custom';

const RANGE_LABELS: Record<RangeKey, string> = {
  '7': 'Last 7 Days',
  '10': 'Last 10 Days',
  '15': 'Last 15 Days',
  '20': 'Last 20 Days',
  '25': 'Last 25 Days',
  '28': 'Last 28 Days',
  all: 'All time',
  custom: 'Custom range',
};

const RANGE_DAYS: Partial<Record<RangeKey, number>> = {
  '7': 7,
  '10': 10,
  '15': 15,
  '20': 20,
  '25': 25,
  '28': 28,
};

type MethodFilter = 'all' | 'rfid' | 'fingerprint' | 'remote' | 'exit';
type CategoryFilter = 'all' | Role;

const TABS: { key: MethodFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'rfid', label: 'RFID' },
  { key: 'fingerprint', label: 'Fingerprint' },
  { key: 'remote', label: 'Remote' },
  { key: 'exit', label: 'Exit Button' },
];

/**
 * Category pill shown next to the entry. Tenant must never look like a
 * decorative neutral chip: it uses the amber warning ink so an owner scanning
 * the log can separate tenant activity from their own at a glance.
 */
const ROLE_PILL: Record<Role, string> = {
  owner: 'border-emerald-300/30 bg-emerald-400/10 text-emerald-200',
  parent: 'border-plum-300/30 bg-plum-400/10 text-plum-300',
  tenant: 'border-amber-300/30 bg-amber-400/[0.15] text-amber-200',
  guest: 'border-white/15 bg-white/[0.06] text-navy-400',
};

const METHOD_META: Record<CredentialType, { label: string; icon: IconName; tone: 'brand' | 'green' | 'violet' | 'slate' | 'red' }> = {
  rfid: { label: 'RFID', icon: 'card', tone: 'brand' },
  fingerprint: { label: 'Fingerprint', icon: 'fingerprint', tone: 'green' },
  proximity: { label: 'Bluetooth Proximity', icon: 'wifi', tone: 'green' },
  remote: { label: 'Remote Unlock', icon: 'unlock', tone: 'violet' },
  exit: { label: 'Exit Button', icon: 'logout', tone: 'brand' },
  admin: { label: 'Admin Action', icon: 'settings', tone: 'slate' },
  unknown: { label: 'Unknown Credential', icon: 'alert', tone: 'red' },
  system: { label: 'System Event', icon: 'activity', tone: 'slate' },
};

export function AccessEvents() {
  const { user, demoMode } = useAuth();
  const data = useData();
  const toast = useToast();
  const navigate = useNavigate();
  const canViewAll = can(user, 'events.viewAll');
  const canDelete = canViewAll;
  const scoped = useMemo(() => visibleEvents(user, data.accessEvents), [data.accessEvents, user]);
  const rolesByUser = useMemo(
    () => new Map(data.users.map((account) => [account.uid, account.role])),
    [data.users],
  );
  // Events are enriched with the credential/tenancy role in the data layer; this
  // fallback covers demo rows and any event written before that enrichment.
  const roleFor = useCallback(
    (event: AccessEvent): Role | undefined =>
      event.actorRole ?? (event.userId ? rolesByUser.get(event.userId) : undefined),
    [rolesByUser],
  );
  const refreshEvents = data.refreshEvents;

  // Pick up controller-batched RFID, fingerprint and GPIO 3 exit events as
  // soon as they arrive, without reloading the other ten collections. The first
  // read is immediate; while the page is visible a short poll keeps new exit
  // presses appearing without a manual reload. Hidden tabs never poll.
  useEffect(() => {
    void refreshEvents();
    const tick = () => {
      if (document.visibilityState === 'hidden') return;
      void refreshEvents(true);
    };
    const timer = window.setInterval(tick, 5_000);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void refreshEvents(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshEvents]);

  const [searchParams] = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  const deferredQuery = useDeferredValue(query);
  const [entranceId, setEntranceId] = useState('all');
  const [range, setRange] = useState<RangeKey>('7');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [method, setMethod] = useState<MethodFilter>('all');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const filtered = useMemo(() => {
    const term = deferredQuery.trim().toLowerCase();
    const now = Date.now();
    const rangeDays = RANGE_DAYS[range] ?? null;
    const rangeStart = rangeDays ? now - rangeDays * 86_400_000 : null;
    const fromTime = from ? new Date(`${from}T00:00:00`).getTime() : null;
    const toTime = to ? new Date(`${to}T23:59:59`).getTime() : null;

    return scoped
      .filter((event) => {
        if (entranceId !== 'all' && event.entranceId !== entranceId) return false;
        if (method === 'remote' && event.credentialType !== 'remote') return false;
        if (method !== 'all' && method !== 'remote' && event.credentialType !== method) return false;
        if (category !== 'all' && roleFor(event) !== category) return false;
        const time = new Date(event.timestamp).getTime();
        if (rangeStart !== null && time < rangeStart) return false;
        if (fromTime !== null && time < fromTime) return false;
        if (toTime !== null && time > toTime) return false;
        if (term) {
          const role = roleFor(event);
          const haystack =
            `${event.userName} ${role ? ROLE_SHORT[role] : ''} ${event.credentialReference} ${event.entranceName} ${event.note ?? ''}`.toLowerCase();
          if (!haystack.includes(term)) return false;
        }
        return true;
      })
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }, [scoped, deferredQuery, entranceId, method, category, range, from, to, roleFor]);

  // A filter change defines a new working set, so a selection from the previous
  // view must not survive (and accidentally delete) hidden rows.
  useEffect(() => {
    setSelectedIds(new Set());
    setDeleteOpen(false);
  }, [deferredQuery, entranceId, method, category, range, from, to]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const rows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const selectedEvents = useMemo(
    () => filtered.filter((event) => selectedIds.has(event.eventId)),
    [filtered, selectedIds],
  );
  const selectedCount = selectedEvents.length;
  const allSelected = filtered.length > 0 && selectedCount === filtered.length;
  const someSelected = selectedCount > 0 && !allSelected;

  const toggleOne = useCallback((eventId: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      const everyVisibleSelected = filtered.length > 0 && filtered.every((event) => next.has(event.eventId));
      if (everyVisibleSelected) {
        for (const event of filtered) next.delete(event.eventId);
      } else {
        for (const event of filtered) next.add(event.eventId);
      }
      return next;
    });
  }, [filtered]);

  const deleteSelected = async () => {
    if (selectedCount === 0 || deleteBusy) return;
    setDeleteBusy(true);
    try {
      const count = await data.removeAccessEvents(selectedEvents.map((event) => event.eventId));
      setSelectedIds(new Set());
      setDeleteOpen(false);
      toast.success(
        'Access logs deleted',
        `${count} ${count === 1 ? 'entry was' : 'entries were'} permanently removed from Supabase.`,
      );
    } catch (err) {
      toast.error(
        'Could not delete logs',
        err instanceof Error ? err.message : 'The database rejected the delete request.',
      );
    } finally {
      setDeleteBusy(false);
    }
  };

  const exportCsv = () => {
    const csv = toCsv(
      filtered.map((event) => ({
        time: formatDateTime(event.timestamp),
        user: event.userName,
        role: roleFor(event) ? ROLE_SHORT[roleFor(event) as Role] : '',
        method: event.credentialType,
        credential: event.credentialReference,
        entrance: event.entranceName,
        result: event.result,
        source: event.source,
        note: event.note ?? '',
      })),
      ['time', 'user', 'role', 'method', 'credential', 'entrance', 'result', 'source', 'note'],
    );
    downloadCsv(`smart-access-events-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  };

  return (
    <div>
      <ScreenHeader
        title="Access Logs"
        back={() => navigate('/')}
        actions={
          <>
            <div className="relative">
              <Icon
                name="calendar"
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy-400"
              />
              <Select
                aria-label="Date range"
                value={range}
                onChange={(event) => {
                  setRange(event.target.value as RangeKey);
                  setPage(1);
                }}
                className="h-10 w-[156px] rounded-full border-white/10 bg-[#1b2536] py-0 pl-9 pr-8 text-[12.5px] font-medium"
              >
                {(Object.keys(RANGE_LABELS) as RangeKey[]).map((key) => (
                  <option key={key} value={key}>
                    {RANGE_LABELS[key]}
                  </option>
                ))}
              </Select>
            </div>
            <Button variant="secondary" icon="download" onClick={exportCsv} disabled={filtered.length === 0}>
              <span className="hidden sm:inline">Export CSV</span>
            </Button>
          </>
        }
      />

      <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-white/10 bg-[#1b2536] px-3.5 py-3">
        <Icon name="clock" className="mt-0.5 h-4 w-4 shrink-0 text-brand-300" />
        <p className="text-[11.5px] leading-relaxed text-navy-500">
          <span className="font-semibold text-navy-800">28-day retention.</span> Access logs are retained
          for exactly 28 days. A scheduled database job permanently deletes every entry older than that
          once a day, and entries you select and delete here are removed immediately and cannot be
          recovered.
        </p>
      </div>

      {!canViewAll && (
        <Alert tone="info" className="mb-4">
          You are viewing only events linked to your own account. Building-wide history requires the “view
          all access events” permission.
        </Alert>
      )}

      {range === 'custom' && (
        <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="text-[12px] font-medium text-navy-600">
            From
            <Input
              type="date"
              value={from}
              onChange={(event) => {
                setFrom(event.target.value);
                setPage(1);
              }}
              className="mt-1"
            />
          </label>
          <label className="text-[12px] font-medium text-navy-600">
            To
            <Input
              type="date"
              value={to}
              onChange={(event) => {
                setTo(event.target.value);
                setPage(1);
              }}
              className="mt-1"
            />
          </label>
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => {
                setMethod(tab.key);
                setPage(1);
              }}
              aria-pressed={method === tab.key}
              className={
                method === tab.key
                  ? 'rounded-full bg-brand-600 px-4 py-2 text-[12.5px] font-semibold text-white shadow-sm'
                  : 'rounded-full border border-white/10 bg-[#1b2536] px-4 py-2 text-[12.5px] font-medium text-navy-600 transition hover:border-emerald-300/30 hover:text-brand-300'
              }
            >
              {tab.label}
            </button>
          ))}

        <div className="relative ml-auto w-full sm:w-64">
          <Icon
            name="search"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy-300"
          />
          <Input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            placeholder="Search name, credential, note…"
            aria-label="Search access logs"
            className="h-10 pl-9"
          />
        </div>
        {data.entrances.length > 1 && (
          <Select
            aria-label="Filter by entrance"
            value={entranceId}
            onChange={(event) => {
              setEntranceId(event.target.value);
              setPage(1);
            }}
            className="h-10 w-full border-white/10 sm:w-[170px]"
          >
            <option value="all">All entrances</option>
            {data.entrances.map((entrance) => (
              <option key={entrance.entranceId} value={entrance.entranceId}>
                {entrance.name}
              </option>
            ))}
          </Select>
        )}
        <Select
          aria-label="Filter by category"
          value={category}
          onChange={(event) => {
            setCategory(event.target.value as CategoryFilter);
            setPage(1);
          }}
          className="h-10 w-full border-white/10 sm:w-[150px]"
        >
          <option value="all">All categories</option>
          {ROLES.map((role) => (
            <option key={role} value={role}>
              {ROLE_SHORT[role]}
            </option>
          ))}
        </Select>
      </div>

      <Card>
        {filtered.length === 0 ? (
          <div className="px-5 py-14 text-center">
            <IconTile icon="activity" tone="slate" size="lg" className="mx-auto rounded-full" />
            <p className="mt-3 text-[13.5px] font-semibold text-navy-800">No access events in this range</p>
            <p className="mx-auto mt-1 max-w-sm text-[12px] leading-relaxed text-navy-500">
              Widen the date range or clear the filters. Events appear when a credential is used, a remote
              unlock is requested or an administrator acts.
            </p>
            <Button
              variant="secondary"
              size="sm"
              className="mt-3"
              onClick={() => {
                setQuery('');
                setEntranceId('all');
                setMethod('all');
                setCategory('all');
                setRange('7');
                setFrom('');
                setTo('');
                setPage(1);
              }}
            >
              Reset filters
            </Button>
          </div>
        ) : (
          <>
            {canDelete && (
              <div className="flex flex-wrap items-center gap-3 border-b border-white/[0.07] bg-[#192234] px-4 py-2.5 sm:px-5">
                <SelectAllCheckbox
                  checked={allSelected}
                  indeterminate={someSelected}
                  onChange={toggleAll}
                  label="Select all filtered access logs"
                />
                <span className="text-[12px] font-medium text-navy-600">Select all</span>
                <span className="mono text-[10.5px] uppercase tracking-[0.1em] text-navy-400">
                  {filtered.length} filtered {filtered.length === 1 ? 'entry' : 'entries'}
                </span>
                <div className="ml-auto flex items-center gap-2">
                  {selectedCount > 0 && (
                    <span className="text-[11.5px] font-medium text-navy-500">{selectedCount} selected</span>
                  )}
                  <Button
                    variant="danger"
                    size="sm"
                    icon="trash"
                    disabled={selectedCount === 0 || deleteBusy}
                    onClick={() => setDeleteOpen(true)}
                  >
                    Delete{selectedCount > 0 ? ` (${selectedCount})` : ''}
                  </Button>
                </div>
              </div>
            )}

            <ul
              key={`${method}-${range}-${entranceId}-${deferredQuery}`}
              className="animate-fade-in divide-y divide-white/[0.07]"
            >
              {rows.map((event) => (
                <EventRow
                  key={event.eventId}
                  event={event}
                  actorRole={roleFor(event)}
                  selectable={canDelete}
                  selected={selectedIds.has(event.eventId)}
                  onToggle={toggleOne}
                />
              ))}
            </ul>
            {filtered.length > PAGE_SIZE && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] px-5 py-3">
                <p className="text-[11.5px] text-navy-400">
                  Showing {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, filtered.length)} of{' '}
                  {filtered.length}
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setPage((value) => Math.max(1, value - 1))}
                    disabled={currentPage <= 1}
                  >
                    Previous
                  </Button>
                  <span className="text-[11.5px] text-navy-500">
                    {currentPage} / {totalPages}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setPage((value) => Math.min(totalPages, value + 1))}
                    disabled={currentPage >= totalPages}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {demoMode && <Badge tone="demo">Demo events</Badge>}
        <p className="text-[11px] leading-relaxed text-navy-400">
          A granted event means the controller or backend authorised the credential and released the lock.
          The GPIO 3 push exit button is logged as its own trigger, but neither entry nor exit is confirmed
          without a door-position sensor, which this system does not have. Deleted logs are removed
          permanently, and logs are retained for exactly 28 days before the daily cleanup deletes them.
        </p>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        title={`Delete ${selectedCount} ${selectedCount === 1 ? 'access log' : 'access logs'}?`}
        description="This permanently removes the selected rows from the Supabase database. It cannot be undone."
        confirmLabel={deleteBusy ? 'Deleting…' : 'Delete permanently'}
        busy={deleteBusy}
        onConfirm={() => void deleteSelected()}
        onCancel={() => setDeleteOpen(false)}
        onClose={() => setDeleteOpen(false)}
      >
        <Alert tone="danger" title="Permanent deletion">
          {selectedCount === 1 ? 'This entry' : `These ${selectedCount} entries`} will disappear from the
          access log and from the database immediately. Users, RFID cards, fingerprints, cameras, entrances
          and devices are not affected.
        </Alert>
      </ConfirmDialog>
    </div>
  );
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

const EventRow = memo(function EventRow({
  event,
  actorRole,
  selectable,
  selected,
  onToggle,
}: {
  event: AccessEvent;
  actorRole?: Role;
  selectable: boolean;
  selected: boolean;
  onToggle: (eventId: string) => void;
}) {
  // Old controller builds named this trigger with long identifiers such as
  // `push_exit_button_exit_switch_gpio3`. Recognise the trigger from any field
  // and show the same short label as the other methods.
  const isExit =
    event.credentialType === 'exit' ||
    /exit|egress|rex|request[_-]?to[_-]?exit|gpio[_-]?3|push[_-]?(exit|button)/i.test(
      `${event.credentialType} ${event.credentialReference} ${event.userName}`,
    );
  const meta = isExit ? METHOD_META.exit : METHOD_META[event.credentialType] ?? METHOD_META.system;
  const granted = event.result === 'granted';
  const needsAccessWord = event.credentialType === 'rfid' || event.credentialType === 'fingerprint';
  const title = isExit
    ? meta.label
    : `${meta.label}${granted && needsAccessWord ? ' Access' : ''} – ${event.userName}`;

  return (
    <li className="log-row flex items-start gap-2.5 px-4 py-3 sm:items-center sm:gap-3 sm:px-5">
      {selectable && (
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggle(event.eventId)}
          aria-label={`Select ${title}`}
          className="h-4 w-4 shrink-0 cursor-pointer rounded border-navy-300 accent-brand-600"
        />
      )}
      <IconTile icon={meta.icon} tone={meta.tone} className="hidden sm:inline-flex" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 text-[13px] font-semibold leading-snug text-navy-900 [overflow-wrap:anywhere]">
            {title}
          </p>
          {actorRole && (
            <span
              className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide ${ROLE_PILL[actorRole]}`}
              title={`Performed by ${ROLE_SHORT[actorRole]}`}
            >
              {ROLE_SHORT[actorRole]}
            </span>
          )}
        </div>
        <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px] leading-snug text-navy-400">
          <span className="mono text-navy-500">{formatDateTime(event.timestamp)}</span>
          <span aria-hidden="true" className="text-navy-300">/</span>
          <span>{relativeTime(event.timestamp)}</span>
          {event.entranceName && (
            <>
              <span aria-hidden="true" className="text-navy-300">/</span>
              <span className="truncate">{event.entranceName}</span>
            </>
          )}
          <span className="mono rounded border border-white/10 bg-[#0f1622]/70 px-1 py-px text-[9.5px] uppercase tracking-[0.08em] text-navy-400">
            {event.eventId.slice(-6).toUpperCase()}
          </span>
          <CopyButton value={event.eventId} label="Copy event ID" compact className="px-1" />
        </p>
        {event.note && (
          <p className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-navy-400">{event.note}</p>
        )}
      </div>
      <StatusPill status={event.result} className="shrink-0 self-start sm:self-center" />
    </li>
  );
});
