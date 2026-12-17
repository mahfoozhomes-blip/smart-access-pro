import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { DEMO_PASSWORD, DEMO_SESSION_KEY } from '../data/demoSeed';
import type {
  AccessEvent,
  AccessMethod,
  AppUser,
  CameraConfig,
  Device,
  Entrance,
  FingerprintRecord,
  Floor,
  Invitation,
  ProximityCredential,
  RfidCard,
  Tenant,
  UnlockCommand,
} from '../lib/types';
import { getRepository } from '../services';
import { supabase } from '../lib/supabaseClient';
import {
  buildCredentialLabels,
  dedupeFingerprints,
  dedupeRfidCards,
  enrichAccessEvents,
  isUnrecognizedCard,
} from '../lib/credentials';
import { normalizeUid } from '../lib/format';
import { createId } from '../lib/events';
import { authorizeUnlock } from '../lib/permissions';
import {
  hasTenantAccessEnded,
  TENANT_ACCESS_DENIAL_MESSAGES,
  tenantAccessDenial,
} from '../lib/access';
import {
  applyPresence,
  isDeviceFresh,
  DEVICE_CACHE_TRUST_MS,
  DEVICE_POLL_INTERVAL_MS,
  DEVICE_PRESENCE_TICK_MS,
} from '../lib/presence';
import { isDemoMode as configuredDemoMode } from '../lib/env';
import type { RepoMode, Repository } from '../services/repository';
import {
  createProximityPairingLink,
  performCredentialDelete,
  performEnrollment,
  performRemoteUnlock,
  type CredentialDeleteOutcome,
  type EnrollmentOutcome,
  type ProximityPairingLink,
  type UnlockOutcome,
} from '../services/unlockService';

interface DataState {
  users: AppUser[];
  devices: Device[];
  entrances: Entrance[];
  floors: Floor[];
  tenants: Tenant[];
  rfidCards: RfidCard[];
  fingerprintRecords: FingerprintRecord[];
  proximityCredentials: ProximityCredential[];
  accessEvents: AccessEvent[];
  unlockCommands: UnlockCommand[];
  cameras: CameraConfig[];
  invitations: Invitation[];
}

const EMPTY_DATA: DataState = {
  users: [],
  devices: [],
  entrances: [],
  floors: [],
  tenants: [],
  rfidCards: [],
  fingerprintRecords: [],
  proximityCredentials: [],
  accessEvents: [],
  unlockCommands: [],
  cameras: [],
  invitations: [],
};

interface AuthValue {
  mode: RepoMode;
  ready: boolean;
  user: AppUser | null;
  tenant: Tenant | null;
  signingIn: boolean;
  authError: string | null;
  profilePending: boolean;
  demoMode: boolean;
  toggleRemoteUnlock: (enabled: boolean) => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signInAsDemo: (uid: string) => Promise<void>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
}

interface DataValue extends DataState {
  tenant: Tenant | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Refreshes only access logs, avoiding a full eleven-collection reload. */
  refreshEvents: (force?: boolean) => Promise<void>;
  /** Refreshes only controller telemetry (presence, lock state, heartbeat). */
  refreshDevices: () => Promise<void>;
  /** Permanently deletes access logs from the database and local state. */
  removeAccessEvents: (eventIds: string[]) => Promise<number>;
  updateUser: (uid: string, patch: Partial<AppUser>) => Promise<void>;
  toggleRemoteUnlock: (enabled: boolean) => Promise<void>;
  saveDevice: (device: Device) => Promise<void>;
  saveCamera: (camera: CameraConfig) => Promise<void>;
  removeCamera: (cameraId: string) => Promise<void>;
  saveRfidCard: (card: RfidCard) => Promise<void>;
  removeRfidCard: (card: RfidCard) => Promise<CredentialDeleteOutcome>;
  clearRfidCards: () => Promise<CredentialDeleteOutcome>;
  reconcileRfidCards: () => Promise<CredentialDeleteOutcome>;
  saveFingerprint: (record: FingerprintRecord) => Promise<void>;
  removeFingerprint: (record: FingerprintRecord) => Promise<CredentialDeleteOutcome>;
  clearFingerprints: () => Promise<CredentialDeleteOutcome>;
  reconcileFingerprints: () => Promise<CredentialDeleteOutcome>;
  saveProximity: (record: ProximityCredential) => Promise<void>;
  removeProximity: (record: ProximityCredential) => Promise<CredentialDeleteOutcome>;
  clearProximity: () => Promise<CredentialDeleteOutcome>;
  reconcileProximity: () => Promise<CredentialDeleteOutcome>;
  saveTenant: (tenant: Tenant) => Promise<void>;
  /** Deletes the tenancy and cleans up linked accounts, links and credentials. */
  removeTenant: (tenantId: string) => Promise<void>;
  /** Permanently deletes an account plus its tenancy, share keys and credentials. */
  deleteUser: (uid: string) => Promise<void>;
  /** Revokes or restores an account's unlock access without deleting anything. */
  setUserAccess: (uid: string, enabled: boolean) => Promise<void>;
  /** Revokes or restores a tenancy's access, its accounts and its share keys. */
  setTenantAccess: (tenantId: string, enabled: boolean) => Promise<void>;
  /** Revokes or restores one method for one account, leaving the others intact. */
  setUserMethodAccess: (uid: string, method: AccessMethod, enabled: boolean) => Promise<void>;
  /** Same per-method control for a person who has no sign-in account yet. */
  setTenantMethodAccess: (tenantId: string, method: AccessMethod, enabled: boolean) => Promise<void>;
  saveInvitation: (invitation: Invitation) => Promise<void>;
  revokeInvitation: (invitationId: string) => Promise<void>;
  deleteInvitation: (invitationId: string) => Promise<void>;
  /** Deletes several share links in one batch, e.g. "Select all" in Share Key. */
  deleteInvitations: (invitationIds: string[]) => Promise<number>;
  /** `onQueued` fires as soon as the server has queued the command. */
  requestUnlock: (deviceId: string, onQueued?: () => void) => Promise<UnlockOutcome>;
  /** Turns Party Mode on or off for a controller and writes an audit entry. */
  setPartyMode: (deviceId: string, enabled: boolean) => Promise<void>;
  startEnrollment: (
    deviceId: string,
    kind: 'fingerprint' | 'rfid' | 'proximity',
    label: string,
    onCommandId?: (commandId: string) => void,
  ) => Promise<EnrollmentOutcome>;
  createProximityLink: (
    deviceId: string,
    label: string,
    assignedUserId: string,
    assignedName: string,
    role: string,
  ) => Promise<ProximityPairingLink>;
  resetDemoData: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);
const DataContext = createContext<DataValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [repo, setRepo] = useState<Repository | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [authUid, setAuthUid] = useState<string | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [profilePending, setProfilePending] = useState(false);

  const [data, setData] = useState<DataState>(EMPTY_DATA);
  // Ticks so a controller that stops sending heartbeats flips to Offline
  // without waiting for a reload.
  const [presenceNow, setPresenceNow] = useState(() => Date.now());
  // Bumped when the next tenancy end time arrives so the sweep below runs
  // without waiting for a reload.
  const [expiryTick, setExpiryTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadKey, setLoadKey] = useState(0);
  const repoRef = useRef<Repository | null>(null);
  // Refresh bookkeeping: bursty callers (mutations, page mounts, remote unlock)
  // must not stack full reloads or flash the app back into a loading state.
  const loadingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const loadedOnceRef = useRef(false);
  const lastLoadRef = useRef(0);

  // --- repository + auth bootstrap -----------------------------------------
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;

    (async () => {
      let created: Repository;
      try {
        created = await getRepository();
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : 'Could not initialise the data layer.');
          setAuthReady(true);
          setLoading(false);
        }
        return;
      }
      if (cancelled) return;
      repoRef.current = created;
      setRepo(created);

      if (created.mode === 'demo') {
        try {
          setAuthUid(localStorage.getItem(DEMO_SESSION_KEY));
        } catch {
          setAuthUid(null);
        }
        setAuthReady(true);
        return;
      }

      try {
        const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
          if (cancelled) return;
          setAuthUid(session?.user.id ?? null);
          setAuthReady(true);
        });
        unsubscribe = () => authListener.subscription.unsubscribe();

        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        if (!cancelled) {
          setAuthUid(data.session?.user.id ?? null);
          setAuthReady(true);
        }
      } catch (err) {
        setBootError(err instanceof Error ? err.message : 'Supabase Authentication could not start.');
        setAuthReady(true);
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  // --- data loading --------------------------------------------------------
  useEffect(() => {
    if (!repo) return;
    if (repo.mode !== 'demo' && !authUid) {
      setData(EMPTY_DATA);
      setProfilePending(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    loadingRef.current = true;
    if (!loadedOnceRef.current) setLoading(true);
    (async () => {
      try {
        let profileStatus: 'pending' | 'active' | 'disabled' | null = null;
        if (repo.mode === 'supabase') {
          profileStatus = (await repo.getCurrentProfileStatus?.()) ?? null;
        }
        const [
          users,
          devices,
          entrances,
          floors,
          tenants,
          rfidCards,
          fingerprintRecords,
          proximityCredentials,
          accessEvents,
          unlockCommands,
          cameras,
          invitations,
        ] = await Promise.all([
          repo.getAll('users'),
          repo.getAll('devices'),
          repo.getAll('entrances'),
          repo.getAll('floors'),
          repo.getAll('tenants'),
          repo.getAll('rfidCards'),
          repo.getAll('fingerprintRecords'),
          repo.getAll('proximityCredentials'),
          repo.getAll('accessEvents'),
          repo.getAll('unlockCommands'),
          repo.getAll('cameras'),
          repo.getAll('invitations'),
        ]);
        if (cancelled) return;
        accessEvents.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        // A profile created by the sign-in trigger starts with the database
        // default role. When the account is linked to a tenancy, the role the
        // administrator chose for that person is the real assignment, so apply
        // it to the signed-in profile (self-update only). A failed write is
        // ignored and retried after the next reload; the page still shows the
        // chosen role so logs and Users never fall back to Tenant.
        let effectiveUsers = users;
        if (repo.mode === 'supabase' && authUid) {
          const self = users.find((account) => account.uid === authUid);
          const tenancyRole = self?.tenantId
            ? tenants.find((tenant) => tenant.tenantId === self.tenantId)?.role
            : undefined;
          if (self && tenancyRole && tenancyRole !== self.role) {
            effectiveUsers = users.map((account) =>
              account.uid === self.uid ? { ...account, role: tenancyRole } : account,
            );
            void repo
              .update('users', self.uid, { role: tenancyRole })
              .catch(() => {
                // Offline or restricted write: the next load tries again.
              });
          }
        }
        // A controller heartbeat and the website can each have written a row for
        // the same physical credential. Show one row (the labelled one) even
        // before the backend's next cleanup pass, and resolve access-log names
        // from the current credential labels.
        const uniqueCards = dedupeRfidCards(rfidCards);
        const uniqueFingerprints = dedupeFingerprints(fingerprintRecords);
        const labelledEvents = enrichAccessEvents(
          accessEvents,
          buildCredentialLabels(uniqueCards, uniqueFingerprints, effectiveUsers, tenants),
        );
        setData({
          users: effectiveUsers,
          devices,
          entrances,
          floors,
          tenants,
          rfidCards: uniqueCards,
          fingerprintRecords: uniqueFingerprints,
          proximityCredentials,
          accessEvents: labelledEvents,
          unlockCommands,
          cameras,
          invitations,
        });
        setProfilePending(
          Boolean(authUid && repo.mode === 'supabase' &&
            (profileStatus === null || profileStatus === 'pending')),
        );
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Could not load data. Check your connection and Supabase database permissions.',
          );
        }
      } finally {
        loadingRef.current = false;
        if (!cancelled) {
          loadedOnceRef.current = true;
          lastLoadRef.current = Date.now();
          setLoading(false);
          if (refreshQueuedRef.current) {
            refreshQueuedRef.current = false;
            setLoadKey((key) => key + 1);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repo, authUid, loadKey]);

  // Tenancy end dates are enforced by the backend on every unlock and
  // credential decision. Marking an ended tenancy Expired here as well keeps
  // Users, the method switches and share keys in the same state without waiting
  // for an admin action. The end date itself is never extended automatically.
  useEffect(() => {
    if (!repo) return;
    if (repo.mode !== 'demo' && !authUid) return;
    const now = Date.now();
    const due = data.tenants.filter(
      (tenant) => tenant.status === 'active' && hasTenantAccessEnded(tenant, now),
    );
    if (due.length > 0) {
      const dueIds = new Set(due.map((tenant) => tenant.tenantId));
      setData((prev) => ({
        ...prev,
        tenants: prev.tenants.map((tenant) =>
          dueIds.has(tenant.tenantId) ? { ...tenant, status: 'expired' } : tenant,
        ),
      }));
      // Authorization already refuses an ended window; this marker keeps the
      // stored state consistent for every screen and client. If the write fails
      // the date still blocks access and the next load retries the marker.
      for (const tenant of due) {
        void repo.update('tenants', tenant.tenantId, { status: 'expired' }).catch(() => {
          // Transient write failure: the end date remains authoritative.
        });
      }
    }
    const nextEnd = data.tenants.reduce<number>((soonest, tenant) => {
      if (tenant.status !== 'active' || tenant.noExpiry === true) return soonest;
      const until = Date.parse(String(tenant.validUntil ?? ''));
      if (!Number.isFinite(until) || until <= now) return soonest;
      return soonest === 0 || until < soonest ? until : soonest;
    }, 0);
    if (nextEnd === 0) return;
    const timer = window.setTimeout(
      () => setExpiryTick((value) => value + 1),
      Math.min(nextEnd - now + 250, 2_000_000_000),
    );
    return () => window.clearTimeout(timer);
  }, [repo, authUid, data.tenants, expiryTick]);

  // Presence ticks: a controller that stops heartbeating flips to Offline on
  // its own, because a powered-off board can never report its own shutdown.
  useEffect(() => {
    const timer = window.setInterval(() => setPresenceNow(Date.now()), DEVICE_PRESENCE_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // Background telemetry polling keeps presence, lock state and firmware fresh
  // without a page reload. It pauses while the tab is hidden; returning to the
  // tab refreshes immediately so the first glance is never stale.
  useEffect(() => {
    if (!repo || repo.mode === 'demo' || !authUid) return;
    let cancelled = false;
    const poll = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const devices = await repo.getAll('devices');
        if (!cancelled) setData((prev) => ({ ...prev, devices }));
      } catch {
        // Offline or a transient read failure: keep the last known state.
      }
    };
    const timer = window.setInterval(() => void poll(), DEVICE_POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      setPresenceNow(Date.now());
      void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [repo, authUid]);

  const devices = useMemo(
    () => applyPresence(data.devices, presenceNow),
    [data.devices, presenceNow],
  );

  const refresh = useCallback(async () => {
    // One reload at a time. A caller that arrives while a load is running only
    // schedules a single follow-up pass instead of queueing another full read.
    if (loadingRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    // A page mount right after a load already has fresh data; refetching all
    // collections again would only add latency and re-renders.
    if (Date.now() - lastLoadRef.current < 1200) return;
    setLoadKey((key) => key + 1);
  }, []);

  const refreshEvents = useCallback(async (force = false) => {
    const activeRepo = repoRef.current;
    if (!activeRepo) return;
    if (activeRepo.mode !== 'demo' && !authUid) return;
    // The provider just loaded this collection on mount; avoid a duplicate
    // request when a page opens immediately afterwards. A forced refresh (for
    // example right after an unlock) always runs.
    if (!force && Date.now() - lastLoadRef.current < 1500) return;
    try {
      const events = await activeRepo.getAll('accessEvents');
      events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      setData((prev) => {
        const next = enrichAccessEvents(
          events,
          buildCredentialLabels(prev.rfidCards, prev.fingerprintRecords, prev.users, prev.tenants),
        );
        // Background polling must not re-render the log when nothing changed;
        // only a genuinely new or updated entry replaces the array.
        if (sameAccessEvents(prev.accessEvents, next)) return prev;
        return { ...prev, accessEvents: next };
      });
    } catch {
      // A background refresh must never replace working data with an error.
    }
  }, [authUid]);

  // Devices only: used by background presence polling and after an unlock, so
  // the app never reloads all eleven collections just to refresh a heartbeat.
  const refreshDevices = useCallback(async () => {
    const activeRepo = repoRef.current;
    if (!activeRepo) return;
    if (activeRepo.mode !== 'demo' && !authUid) return;
    try {
      const devices = await activeRepo.getAll('devices');
      setData((prev) => ({ ...prev, devices }));
    } catch {
      // A background presence refresh must never replace working data.
    }
  }, [authUid]);

  const removeAccessEvents = useCallback(
    async (eventIds: string[]): Promise<number> => {
      const unique = [...new Set(eventIds)].filter(Boolean);
      if (unique.length === 0) return 0;
      const activeRepo = repoRef.current;
      if (!activeRepo) throw new Error('Data layer is not ready yet.');
      const removedIds = new Set(unique);
      const snapshot = data.accessEvents.filter((event) => removedIds.has(event.eventId));

      // Remove from the list first: the rows disappear on click instead of after
      // the network round trip. Restore only if the database rejects the delete.
      setData((prev) => ({
        ...prev,
        accessEvents: prev.accessEvents.filter((event) => !removedIds.has(event.eventId)),
      }));

      try {
        const deleted = await activeRepo.removeMany('accessEvents', unique);
        if (deleted.length === 0) {
          throw new Error(
            'The database did not delete these logs. Your account may not have permission, or the rows were already removed.',
          );
        }
        if (deleted.length < unique.length) {
          const deletedSet = new Set(deleted);
          const untouched = snapshot.filter((event) => !deletedSet.has(event.eventId));
          if (untouched.length > 0) {
            setData((prev) => {
              const present = new Set(prev.accessEvents.map((event) => event.eventId));
              const restore = untouched.filter((event) => !present.has(event.eventId));
              if (restore.length === 0) return prev;
              return {
                ...prev,
                accessEvents: [...prev.accessEvents, ...restore].sort((a, b) =>
                  b.timestamp.localeCompare(a.timestamp),
                ),
              };
            });
          }
        }
        return deleted.length;
      } catch (err) {
        setData((prev) => {
          const present = new Set(prev.accessEvents.map((event) => event.eventId));
          const restore = snapshot.filter((event) => !present.has(event.eventId));
          if (restore.length === 0) return prev;
          return {
            ...prev,
            accessEvents: [...prev.accessEvents, ...restore].sort((a, b) =>
              b.timestamp.localeCompare(a.timestamp),
            ),
          };
        });
        throw err;
      }
    },
    [data.accessEvents],
  );

  const currentUser = useMemo(
    () => (authUid ? data.users.find((u) => u.uid === authUid) ?? null : null),
    [authUid, data.users],
  );
  const currentTenant = useMemo(
    () =>
      currentUser?.tenantId
        ? data.tenants.find((t) => t.tenantId === currentUser.tenantId) ?? null
        : null,
    [currentUser, data.tenants],
  );

  // --- auth actions --------------------------------------------------------
  const signInAsDemo = useCallback(
    async (uid: string) => {
      setAuthError(null);
      const user = data.users.find((u) => u.uid === uid);
      if (!user) {
        const message = 'That demo account does not exist.';
        setAuthError(message);
        throw new Error(message);
      }
      try {
        localStorage.setItem(DEMO_SESSION_KEY, uid);
      } catch {
        // session persistence is best-effort
      }
      setAuthUid(uid);
    },
    [data.users],
  );

  const signIn = useCallback(
    async (email: string, password: string) => {
      setSigningIn(true);
      setAuthError(null);
      try {
        if (isDemoRuntime(repo)) {
          const normalized = email.trim().toLowerCase();
          const match = data.users.find((u) => u.email.toLowerCase() === normalized);
          if (!match) throw new Error('No demo account matches that email address.');
          if (password !== DEMO_PASSWORD) throw new Error(`Incorrect password. Demo password is ${DEMO_PASSWORD}.`);
          await signInAsDemo(match.uid);
          return;
        }
        const { error } = await supabase.auth.signInWithPassword({
          email: email.trim(),
          password,
        });
        if (error) throw error;
      } catch (err) {
        const message = friendlyAuthError(err);
        setAuthError(message);
        throw new Error(message);
      } finally {
        setSigningIn(false);
      }
    },
    [data.users, repo, signInAsDemo],
  );

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    setSigningIn(true);
    try {
      if (isDemoRuntime(repoRef.current)) {
        throw new Error('Google sign-in is unavailable in demo mode.');
      }
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.origin },
      });
      if (error) throw error;
    } catch (err) {
      const message = friendlyAuthError(err);
      setAuthError(message);
      throw new Error(message);
    } finally {
      setSigningIn(false);
    }
  }, []);

  const signOut = useCallback(async () => {
    setAuthError(null);
    if (isDemoRuntime(repoRef.current)) {
      try {
        localStorage.removeItem(DEMO_SESSION_KEY);
      } catch {
        // ignore
      }
      setAuthUid(null);
      return;
    }
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    if (isDemoRuntime(repoRef.current)) {
      throw new Error('Password reset is unavailable for demo accounts.');
    }
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: window.location.origin,
    });
    if (error) throw error;
  }, []);

  // --- mutations -----------------------------------------------------------
  const requireRepo = useCallback((): Repository => {
    if (!repoRef.current) throw new Error('Data layer is not ready yet.');
    return repoRef.current;
  }, []);

  // Optimistic local updates keep credential lists instant after a write; the
  // database copy is identical, so no full refresh is needed to render it.
  const upsertLocalCard = useCallback((card: RfidCard) => {
    const uid = normalizeUid(card.uid ?? '');
    setData((prev) => ({
      ...prev,
      // Replace by record ID *and* by physical UID: a controller-imported row
      // for the same card must disappear immediately, not only after a reload.
      rfidCards: [
        card,
        ...prev.rfidCards.filter(
          (item) => item.cardId !== card.cardId && (!uid || normalizeUid(item.uid ?? '') !== uid),
        ),
      ],
    }));
  }, []);

  const removeLocalCards = useCallback((cardIds: string[]) => {
    const ids = new Set(cardIds);
    setData((prev) => ({ ...prev, rfidCards: prev.rfidCards.filter((item) => !ids.has(item.cardId)) }));
  }, []);

  const upsertLocalFingerprint = useCallback((record: FingerprintRecord) => {
    setData((prev) => ({
      ...prev,
      fingerprintRecords: [
        record,
        // The same sensor slot can be present as an auto-imported row under a
        // different record ID; drop it here so only one entry renders.
        ...prev.fingerprintRecords.filter(
          (item) =>
            item.recordId !== record.recordId &&
            Number(item.sensorTemplateId) !== Number(record.sensorTemplateId),
        ),
      ],
    }));
  }, []);

  const removeLocalFingerprints = useCallback((recordIds: string[]) => {
    const ids = new Set(recordIds);
    setData((prev) => ({
      ...prev,
      fingerprintRecords: prev.fingerprintRecords.filter((item) => !ids.has(item.recordId)),
    }));
  }, []);

  const upsertLocalProximity = useCallback((record: ProximityCredential) => {
    setData((prev) => ({
      ...prev,
      proximityCredentials: [
        record,
        ...prev.proximityCredentials.filter(
          (item) =>
            item.proximityId !== record.proximityId &&
            item.bleAddress !== record.bleAddress,
        ),
      ],
    }));
  }, []);

  const removeLocalProximity = useCallback((proximityIds: string[]) => {
    const ids = new Set(proximityIds);
    setData((prev) => ({
      ...prev,
      proximityCredentials: prev.proximityCredentials.filter(
        (item) => !ids.has(item.proximityId),
      ),
    }));
  }, []);

  // Local-first write: the row changes on click, and only a failed write forces
  // a reconciling reload. Awaiting a full eleven-collection refresh here made
  // every permission toggle feel like a page reload.
  const updateUser = useCallback(
    async (uid: string, patch: Partial<AppUser>) => {
      setData((prev) => ({
        ...prev,
        users: prev.users.map((item) => (item.uid === uid ? { ...item, ...patch } : item)),
      }));
      try {
        await requireRepo().update('users', uid, patch);
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [refresh, requireRepo],
  );

  const toggleRemoteUnlock = useCallback(
    async (enabled: boolean) => {
      if (!currentUser) throw new Error('Sign in required.');
      const tenant = currentUser.tenantId
        ? data.tenants.find((t) => t.tenantId === currentUser.tenantId) ?? null
        : null;
      setData((prev) => ({
        ...prev,
        users: prev.users.map((item) =>
          item.uid === currentUser.uid ? { ...item, remoteUnlockEnabled: enabled } : item,
        ),
        tenants: tenant
          ? prev.tenants.map((item) =>
              item.tenantId === tenant.tenantId
                ? { ...item, permissions: { ...item.permissions, remoteUnlock: enabled } }
                : item,
            )
          : prev.tenants,
      }));
      try {
        await requireRepo().update('users', currentUser.uid, { remoteUnlockEnabled: enabled });
        if (tenant) {
          await requireRepo().update('tenants', tenant.tenantId, {
            permissions: { ...tenant.permissions, remoteUnlock: enabled },
          });
        }
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [currentUser, data.tenants, refresh, requireRepo],
  );

  const saveDevice = useCallback(
    async (device: Device) => {
      // Show the new unlock duration immediately. A guarded refresh can skip
      // while the page is still within its fresh-data window, which used to
      // leave the form showing the old value after a successful save.
      setData((prev) => ({
        ...prev,
        devices: prev.devices.some((item) => item.deviceId === device.deviceId)
          ? prev.devices.map((item) => (item.deviceId === device.deviceId ? device : item))
          : [...prev.devices, device],
      }));
      try {
        await requireRepo().set('devices', device.deviceId, device);
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [refresh, requireRepo],
  );

  // Party Mode is a device flag the controller reads on its next heartbeat. The
  // state is written first so the switch reacts at once, and an admin event is
  // added to the same access log every other action uses.
  const setPartyMode = useCallback(
    async (deviceId: string, enabled: boolean): Promise<void> => {
      const activeRepo = requireRepo();
      const user = currentUser;
      if (!user) throw new Error('Sign in required.');
      const device = data.devices.find((item) => item.deviceId === deviceId);
      if (!device) throw new Error('Unknown controller.');
      const gate = authorizeUnlock(user, device);
      if (!gate.allowed) throw new Error(gate.message ?? 'Party Mode is not permitted.');

      const previous = device.partyMode === true;
      const changedAt = new Date().toISOString();
      setData((prev) => ({
        ...prev,
        devices: prev.devices.map((item) =>
          item.deviceId === deviceId
            ? { ...item, partyMode: enabled, partyModeUpdatedAt: changedAt }
            : item,
        ),
      }));

      try {
        await activeRepo.update('devices', deviceId, {
          partyMode: enabled,
          partyModeUpdatedAt: changedAt,
        });

        const entrance = data.entrances.find((item) => item.entranceId === device.entranceId);
        const event: AccessEvent = {
          eventId: createId('evt'),
          deviceId,
          entranceId: device.entranceId,
          entranceName: entrance?.name ?? 'Entrance',
          userId: user.uid,
          userName: user.displayName,
          actorRole: user.role,
          credentialType: 'admin',
          credentialReference: `party-mode-${enabled ? 'on' : 'off'}`,
          eventType: 'admin',
          result: 'info',
          timestamp: changedAt,
          source: 'admin',
          controllerId: deviceId,
          note: enabled
            ? 'Party Mode turned ON — the relay holds the door unlocked and the auto-relock timer is suspended.'
            : 'Party Mode turned OFF — the relay re-locked and the normal auto-relock timer is active again.',
          isDemo: device.isDemo,
        };
        await activeRepo.set('accessEvents', event.eventId, event);
        setData((prev) => ({ ...prev, accessEvents: [event, ...prev.accessEvents] }));
      } catch (err) {
        // A failed write must not leave the switch showing a state the controller
        // never received.
        setData((prev) => ({
          ...prev,
          devices: prev.devices.map((item) =>
            item.deviceId === deviceId ? { ...item, partyMode: previous } : item,
          ),
        }));
        void refreshDevices();
        throw err;
      }
    },
    [currentUser, data.devices, data.entrances, refreshDevices, requireRepo],
  );

  const saveCamera = useCallback(
    async (camera: CameraConfig) => {
      await requireRepo().set('cameras', camera.cameraId, camera);
      await refresh();
    },
    [refresh, requireRepo],
  );

  const removeCamera = useCallback(
    async (cameraId: string) => {
      await requireRepo().remove('cameras', cameraId);
      await refresh();
    },
    [refresh, requireRepo],
  );

  // Permanent-deletion markers live on the entrance record. The heartbeat
  // rewrites the controller record on every beat, so a marker stored there can
  // be lost by a heartbeat that started moments before the deletion; entrance
  // rows are only written by the dashboard and are never touched by a beat.
  const persistEntranceUpdates = useCallback(
    async (updated: Entrance[]) => {
      if (updated.length === 0) return;
      const activeRepo = requireRepo();
      setData((prev) => ({
        ...prev,
        entrances: prev.entrances.map(
          (entrance) => updated.find((item) => item.entranceId === entrance.entranceId) ?? entrance,
        ),
      }));
      await Promise.all(
        updated.map((entrance) =>
          activeRepo.set('entrances', entrance.entranceId, entrance).catch(() => {
            // The credential row is already gone. A lost marker only means the
            // next heartbeat may import it again, which reconcile can repair.
          }),
        ),
      );
    },
    [requireRepo],
  );

  /**
   * Entrances whose controller handles this credential kind. When specific
   * entrance IDs are given they are used as-is, so a deletion still leaves a
   * marker even if the controller is currently offline or missing.
   */
  const credentialEntrances = useCallback(
    (capability: 'rfidEnrollment' | 'fingerprintEnrollment' | 'proximityEnrollment', entranceIds?: string[]): Entrance[] => {
      const explicit = (entranceIds ?? []).filter((id) => id.length > 0);
      if (explicit.length > 0) {
        const wanted = new Set(explicit);
        return data.entrances.filter((entrance) => wanted.has(entrance.entranceId));
      }
      const handled = new Set(
        data.devices
          .filter((device) => device.capabilities[capability])
          .map((device) => device.entranceId)
          .filter((id) => id.length > 0),
      );
      return data.entrances.filter((entrance) => handled.has(entrance.entranceId));
    },
    [data.devices, data.entrances],
  );

  /**
   * Applies a marker change to the stored entrance row rather than to the
   * rendered snapshot. Deleting a person adds card and fingerprint markers in
   * one operation, and both used to be written from the same stale copy, so the
   * second write erased the first. Re-reading the row first makes them merge.
   */
  const patchEntranceMarkers = useCallback(
    async (entranceIds: string[], patch: (entrance: Entrance) => Entrance) => {
      const activeRepo = requireRepo();
      const ids = [...new Set(entranceIds.filter((id) => id.length > 0))];
      if (ids.length === 0) return;
      const latest = await Promise.all(
        ids.map(async (id) => {
          const stored = await activeRepo.get('entrances', id).catch(() => null);
          return stored ?? data.entrances.find((entrance) => entrance.entranceId === id) ?? null;
        }),
      );
      const changed: Entrance[] = [];
      latest.forEach((entrance, index) => {
        if (!entrance) return;
        const next = patch(entrance);
        if (JSON.stringify(next) !== JSON.stringify(latest[index])) changed.push(next);
      });
      if (changed.length > 0) await persistEntranceUpdates(changed);
    },
    [data.entrances, persistEntranceUpdates, requireRepo],
  );

  /** Marks card UIDs as permanently deleted so heartbeats stop importing them. */
  const tombstoneCards = useCallback(
    async (uids: string[], entranceIds?: string[]) => {
      const wanted = [...new Set(
        uids.map((uid) => normalizeUid(uid)).filter((uid) => uid.length > 0),
      )];
      const targets = credentialEntrances('rfidEnrollment', entranceIds);
      if (wanted.length === 0 || targets.length === 0) return;
      await patchEntranceMarkers(
        targets.map((entrance) => entrance.entranceId),
        (entrance) => ({
          ...entrance,
          deletedCardUids: [...new Set([...(entrance.deletedCardUids ?? []), ...wanted])],
        }),
      );
    },
    [credentialEntrances, patchEntranceMarkers],
  );

  /** Marks fingerprint slots as permanently deleted so heartbeats stop importing them. */
  const tombstoneFingerprints = useCallback(
    async (slots: number[], entranceIds?: string[]) => {
      const wanted = [...new Set(
        slots.filter((slot) => Number.isInteger(slot) && slot >= 1 && slot <= 127),
      )];
      const targets = credentialEntrances('fingerprintEnrollment', entranceIds);
      if (wanted.length === 0 || targets.length === 0) return;
      await patchEntranceMarkers(
        targets.map((entrance) => entrance.entranceId),
        (entrance) => ({
          ...entrance,
          deletedFingerprintSlots: [
            ...new Set([...(entrance.deletedFingerprintSlots ?? []), ...wanted]),
          ],
        }),
      );
    },
    [credentialEntrances, patchEntranceMarkers],
  );

  /** Marks BLE identities as permanently deleted so heartbeats stop importing them. */
  const tombstoneProximity = useCallback(
    async (ids: string[], entranceIds?: string[]) => {
      const wanted = [...new Set(
        ids
          .map((id) => String(id).toUpperCase().replace(/[^0-9A-Z]/g, ''))
          .filter((id) => id.length >= 4),
      )];
      const targets = credentialEntrances('proximityEnrollment', entranceIds);
      if (wanted.length === 0 || targets.length === 0) return;
      await patchEntranceMarkers(
        targets.map((entrance) => entrance.entranceId),
        (entrance) => ({
          ...entrance,
          deletedProximityIds: [...new Set([...(entrance.deletedProximityIds ?? []), ...wanted])],
        }),
      );
    },
    [credentialEntrances, patchEntranceMarkers],
  );

  /**
   * Re-enrolling a credential lifts its permanent-deletion marker. Every
   * entrance of this kind is checked against the stored row, so a marker that
   * was written in another tab (and is missing from this render) still lifts.
   */
  const forgetCardTombstones = useCallback(
    async (uids: string[]) => {
      const wanted = new Set(
        uids.map((uid) => normalizeUid(uid)).filter((uid) => uid.length > 0),
      );
      if (wanted.size === 0) return;
      await patchEntranceMarkers(
        credentialEntrances('rfidEnrollment').map((entrance) => entrance.entranceId),
        (entrance) => ({
          ...entrance,
          deletedCardUids: (entrance.deletedCardUids ?? []).filter((uid) => !wanted.has(uid)),
        }),
      );
    },
    [credentialEntrances, patchEntranceMarkers],
  );

  const forgetFingerprintTombstones = useCallback(
    async (slots: number[]) => {
      const wanted = new Set(
        slots.map((slot) => Number(slot)).filter((slot) => Number.isInteger(slot)),
      );
      if (wanted.size === 0) return;
      await patchEntranceMarkers(
        credentialEntrances('fingerprintEnrollment').map((entrance) => entrance.entranceId),
        (entrance) => ({
          ...entrance,
          deletedFingerprintSlots: (entrance.deletedFingerprintSlots ?? []).filter(
            (slot) => !wanted.has(slot),
          ),
        }),
      );
    },
    [credentialEntrances, patchEntranceMarkers],
  );

  const saveRfidCard = useCallback(
    async (card: RfidCard) => {
      // A switched-off card is a revoked credential. Keeping the flag in sync is
      // what makes the heartbeat label it "Revoked" in Access Logs instead of an
      // ambiguous "Denied", and it keeps the editor's disabled state coherent.
      const next: RfidCard = card.enabled
        ? { ...card, suspendedForAccess: false }
        : { ...card, suspendedForAccess: true };
      // Render first, persist second: the list updates without waiting for the
      // network round trip, and rolls back only if the write really failed.
      upsertLocalCard(next);
      try {
        await requireRepo().set('rfidCards', next.cardId, next);
      } catch (err) {
        removeLocalCards([next.cardId]);
        throw err;
      }
      // An administrator re-added this card, so it is a real credential again.
      await forgetCardTombstones([next.uid]);
    },
    [forgetCardTombstones, removeLocalCards, requireRepo, upsertLocalCard],
  );

  const findCredentialDevice = useCallback(
    (entranceId: string, capability: 'rfidEnrollment' | 'fingerprintEnrollment') =>
      data.devices.find(
        (device) => device.entranceId === entranceId && device.capabilities[capability],
      ) ?? data.devices.find((device) => device.capabilities[capability]),
    [data.devices],
  );

  const removeRfidCard = useCallback(
    async (card: RfidCard): Promise<CredentialDeleteOutcome> => {
      const activeRepo = requireRepo();
      const device = findCredentialDevice(card.entranceId, 'rfidEnrollment');
      // Optimistic removal: the row disappears on confirm, and is restored only
      // if the controller or database rejects the deletion.
      removeLocalCards([card.cardId]);
      const restore = () => upsertLocalCard(card);
      // The website delete never waits on the hardware. The command is stored
      // durably, and the deletion marker written below makes the heartbeat queue
      // it again until the card is really gone from NVS.
      let hardwareMessage = 'Card deleted from the website.';
      if (activeRepo.mode !== 'demo' && device) {
        const outcome = await performCredentialDelete({
          repo: activeRepo,
          device,
          kind: 'rfid',
          target: 'single',
          uid: card.uid,
        });
        if (outcome.message) hardwareMessage = outcome.message;
      }
      try {
        // The repository removes every stored row for this UID, including stale
        // and duplicate copies, not only the visible record ID.
        await activeRepo.remove('rfidCards', card.cardId);
      } catch (err) {
        restore();
        throw err;
      }
      // Permanent tombstone: keep the heartbeat from re-importing this UID even
      // if the controller's inventory report is stale, so the deleted card can
      // never reappear after a page refresh.
      await tombstoneCards([card.uid], [card.entranceId, device?.entranceId ?? '']);
      return { ok: true, message: hardwareMessage, simulated: activeRepo.mode === 'demo' };
    },
    [findCredentialDevice, removeLocalCards, requireRepo, tombstoneCards, upsertLocalCard],
  );

  const clearRfidCards = useCallback(async (): Promise<CredentialDeleteOutcome> => {
    const activeRepo = requireRepo();
    const device = activeRepo.mode === 'demo'
      ? null
      : data.devices.find(
          (item) => item.capabilities.rfidEnrollment &&
            data.rfidCards.some((card) => card.entranceId === item.entranceId),
        ) ?? findCredentialDevice('', 'rfidEnrollment');

    if (activeRepo.mode !== 'demo' && device) {
      // Queued, not waited on: every cleared UID is tombstoned below, so the
      // heartbeat finishes the wipe on the controller even if it is offline now.
      await performCredentialDelete({
        repo: activeRepo,
        device,
        kind: 'rfid',
        target: 'all',
      });
    }

    // Clear every stored row, including duplicates that dedupe hid from the
    // list, so no active or duplicate card can survive a refresh.
    await activeRepo.clearCollection('rfidCards');
    removeLocalCards(data.rfidCards.map((card) => card.cardId));
    // Tombstone every UID we knew about (backend rows plus the controller's last
    // inventory) so a beat that lands before the sensor forgets the cards cannot
    // re-import them into the list.
    const clearedUids = [
      ...data.rfidCards.map((card) => normalizeUid(card.uid ?? '')),
      ...data.devices.flatMap((device) => (device.inventory?.cards ?? []).map((uid) => normalizeUid(uid))),
    ];
    await tombstoneCards(clearedUids, [
      device?.entranceId ?? '',
      ...data.rfidCards.map((card) => card.entranceId),
    ]);
    return { ok: true, message: 'All RFID cards were cleared from the controller and the website.', simulated: activeRepo.mode === 'demo' };
  }, [data.devices, data.rfidCards, findCredentialDevice, removeLocalCards, requireRepo, tombstoneCards]);

  const saveFingerprint = useCallback(
    async (record: FingerprintRecord) => {
      // Mirrors saveRfidCard: a disabled fingerprint is revoked, so the deny-list
      // and the access-log label agree with the switch the administrator sees.
      const next: FingerprintRecord = record.enabled
        ? { ...record, suspendedForAccess: false }
        : { ...record, suspendedForAccess: true };
      upsertLocalFingerprint(next);
      try {
        await requireRepo().set('fingerprintRecords', next.recordId, next);
      } catch (err) {
        removeLocalFingerprints([next.recordId]);
        throw err;
      }
      // The slot is a real credential again; lift its permanent-deletion marker.
      await forgetFingerprintTombstones([Number(next.sensorTemplateId)]);
    },
    [forgetFingerprintTombstones, removeLocalFingerprints, requireRepo, upsertLocalFingerprint],
  );

  const removeFingerprint = useCallback(
    async (record: FingerprintRecord): Promise<CredentialDeleteOutcome> => {
      const activeRepo = requireRepo();
      // Optimistic removal keeps a bulk delete smooth: each confirmed row is
      // gone immediately while the queue talks to the controller in order.
      removeLocalFingerprints([record.recordId]);
      const restore = () => upsertLocalFingerprint(record);
      // Same as a card: the page delete succeeds at once, and the marker keeps
      // the heartbeat deleting the template from the sensor until it is gone.
      let hardwareMessage = 'Fingerprint deleted from the website.';
      if (activeRepo.mode !== 'demo') {
        const device = findCredentialDevice(record.entranceId, 'fingerprintEnrollment');
        if (device) {
          const outcome = await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'fingerprint',
            target: 'single',
            sensorTemplateId: Number(record.sensorTemplateId),
          });
          if (outcome.message) hardwareMessage = outcome.message;
        }
      }
      try {
        // The repository removes every stored row for this sensor slot, so a
        // stale or duplicate copy cannot come back either.
        await activeRepo.remove('fingerprintRecords', record.recordId);
      } catch (err) {
        restore();
        throw err;
      }
      // Permanent tombstone: the heartbeat must not re-import a slot the
      // administrator deleted, even if the sensor still reports it.
      await tombstoneFingerprints([Number(record.sensorTemplateId)], [record.entranceId]);
      return { ok: true, message: hardwareMessage, simulated: activeRepo.mode === 'demo' };
    },
    [findCredentialDevice, removeLocalFingerprints, requireRepo, tombstoneFingerprints, upsertLocalFingerprint],
  );

  const clearFingerprints = useCallback(async (): Promise<CredentialDeleteOutcome> => {
    const activeRepo = requireRepo();
    const device = activeRepo.mode === 'demo'
      ? null
      : data.devices.find(
          (item) => item.capabilities.fingerprintEnrollment &&
            data.fingerprintRecords.some((record) => record.entranceId === item.entranceId),
        ) ?? findCredentialDevice('', 'fingerprintEnrollment');

    if (activeRepo.mode !== 'demo' && device) {
      // Queued, not waited on: every cleared slot is tombstoned below, so the
      // heartbeat finishes the wipe on the sensor even if it is offline now.
      await performCredentialDelete({
        repo: activeRepo,
        device,
        kind: 'fingerprint',
        target: 'all',
      });
    }

    await activeRepo.clearCollection('fingerprintRecords');
    removeLocalFingerprints(data.fingerprintRecords.map((record) => record.recordId));
    const clearedSlots = [
      ...data.fingerprintRecords.map((record) => Number(record.sensorTemplateId)),
      ...data.devices.flatMap((device) => device.inventory?.fingerprints ?? []),
    ];
    await tombstoneFingerprints(clearedSlots, [
      device?.entranceId ?? '',
      ...data.fingerprintRecords.map((record) => record.entranceId),
    ]);
    return { ok: true, message: 'All fingerprints were cleared from the R307S sensor and the website.', simulated: activeRepo.mode === 'demo' };
  }, [data.devices, data.fingerprintRecords, findCredentialDevice, removeLocalFingerprints, requireRepo, tombstoneFingerprints]);

  const reconcileRfidCards = useCallback(async (): Promise<CredentialDeleteOutcome> => {
    const activeRepo = requireRepo();
    const validAssigneeIds = new Set([
      ...data.users.map((account) => account.uid),
      ...data.tenants.map((tenant) => tenant.tenantId),
    ]);

    // A ghost is a controller-imported card nobody claimed: it carries the
    // auto-import label, has no owner and was never named. Reconcile purges it
    // from the controller and the database instead of listing it, which is what
    // used to happen (the ghost showed up after every reconcile).
    const ghostRecords = data.rfidCards.filter(
      (card) =>
        isUnrecognizedCard(card) ||
        Boolean(card.assignedUserId && !validAssigneeIds.has(card.assignedUserId)),
    );

    const removeIds = new Set(ghostRecords.map((card) => card.cardId));
    const ghostRecordUids = new Set(
      ghostRecords.map((card) => normalizeUid(card.uid ?? '')).filter((uid) => uid.length > 0),
    );

    // Records that survive: real records with a live (or no) assignee.
    const keptRecords = data.rfidCards.filter((card) => !removeIds.has(card.cardId));

    // Duplicates: keep the first row per UID and delete the rest.
    const seenUids = new Set<string>();
    for (const card of keptRecords) {
      const uid = normalizeUid(card.uid ?? '');
      if (!uid) continue;
      if (seenUids.has(uid)) removeIds.add(card.cardId);
      else seenUids.add(uid);
    }

    const keptUids = new Set(
      keptRecords
        .filter((card) => !removeIds.has(card.cardId))
        .map((card) => normalizeUid(card.uid ?? ''))
        .filter((uid) => uid.length > 0),
    );

    // Controller ghosts: cards still stored on the hardware that no surviving
    // record describes. They are deleted from the controller too, so they stop
    // opening the door and cannot be re-imported later.
    const deletedGhostUids = new Set<string>();
    const tombstoneByEntrance = new Map<string, Set<string>>();
    const failedDevices = new Set<string>();

    for (const device of data.devices) {
      const entrance = data.entrances.find((item) => item.entranceId === device.entranceId);
      const alreadyDeleted = new Set(
        (entrance?.deletedCardUids ?? []).map((uid) => normalizeUid(uid)),
      );
      const inventoryUids = [...new Set(
        (device.inventory?.cards ?? [])
          .map((uid) => normalizeUid(uid))
          .filter((uid) => uid.length > 0),
      )];
      // Every UID the controller reports without a surviving record is a ghost
      // row candidate; only the ones not already purged need hardware work, so a
      // stale inventory report never re-reports the same ghost forever.
      const allDeviceGhosts = inventoryUids.filter((uid) => !keptUids.has(uid));
      for (const uid of allDeviceGhosts) ghostRecordUids.add(uid);

      const deviceGhosts = allDeviceGhosts.filter((uid) => !alreadyDeleted.has(uid));
      if (deviceGhosts.length === 0) continue;

      let deletedHere = true;
      if (activeRepo.mode !== 'demo' && device.status !== 'online') {
        deletedHere = false;
      } else if (activeRepo.mode !== 'demo' && !device.capabilities.rfidEnrollment) {
        deletedHere = false;
      } else if (activeRepo.mode !== 'demo') {
        for (const uid of deviceGhosts) {
          const outcome = await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'rfid',
            target: 'single',
            uid,
          });
          if (outcome.ok) deletedGhostUids.add(uid);
          else deletedHere = false;
        }
      } else {
        for (const uid of deviceGhosts) deletedGhostUids.add(uid);
      }

      if (!deletedHere) failedDevices.add(device.deviceName || device.deviceId);

      // The marker hides the UID from the list and from future imports even when
      // the hardware delete could not be confirmed.
      const bucket = tombstoneByEntrance.get(device.entranceId) ?? new Set<string>();
      for (const uid of deviceGhosts) bucket.add(uid);
      tombstoneByEntrance.set(device.entranceId, bucket);
    }

    // A ghost row that is already gone from the controller's report is still
    // marked, so a controller that later reports the old UID cannot re-import it.
    for (const card of ghostRecords) {
      const uid = normalizeUid(card.uid ?? '');
      if (!uid || keptUids.has(uid)) continue;
      const bucket = tombstoneByEntrance.get(card.entranceId) ?? new Set<string>();
      bucket.add(uid);
      tombstoneByEntrance.set(card.entranceId, bucket);
    }

    // Any stored row describing a ghost UID is a ghost row as well (an import can
    // create one before the tenant ever sees it).
    for (const card of data.rfidCards) {
      const uid = normalizeUid(card.uid ?? '');
      if (uid && ghostRecordUids.has(uid) && !keptUids.has(uid)) removeIds.add(card.cardId);
    }

    let databaseFailed = false;
    if (removeIds.size > 0) {
      try {
        await activeRepo.removeMany('rfidCards', [...removeIds]);
      } catch {
        // The tombstone below still hides these rows and the heartbeat retries
        // the deletion, but the reconcile must not report a clean result.
        databaseFailed = true;
      }
      removeLocalCards([...removeIds]);
    }

    if (tombstoneByEntrance.size > 0) {
      const targets = data.entrances.filter((entrance) =>
        tombstoneByEntrance.has(entrance.entranceId),
      );
      await persistEntranceUpdates(
        targets.map((entrance) => ({
          ...entrance,
          deletedCardUids: [...new Set([
            ...(entrance.deletedCardUids ?? []).map((uid) => normalizeUid(uid)),
            ...(tombstoneByEntrance.get(entrance.entranceId) ?? []),
          ])],
        })),
      );
    }

    void refresh();

    const summary: string[] = [];
    if (deletedGhostUids.size > 0) {
      summary.push(
        `found and permanently deleted ${deletedGhostUids.size} ghost card(s) from the controller and database`,
      );
    }
    if (removeIds.size > 0) {
      summary.push(`removed ${removeIds.size} stale, duplicate or ghost card record(s) from the database`);
    }
    if (failedDevices.size > 0) {
      summary.push(
        `could not delete the controller copy on ${[...failedDevices].join(', ')} (offline or unsupported firmware); it is hidden and will not be re-imported`,
      );
    }
    if (databaseFailed) {
      summary.push(
        'the website database did not confirm the cleanup; the controller heartbeat retries it',
      );
    }

    return {
      ok: failedDevices.size === 0 && !databaseFailed,
      message: summary.length === 0
        ? 'No ghost or stale RFID cards were found; nothing needed deleting.'
        : `RFID reconcile: ${summary.join('; ')}.`,
      simulated: activeRepo.mode === 'demo',
    };
  }, [data.devices, data.entrances, data.rfidCards, data.users, data.tenants, persistEntranceUpdates, refresh, removeLocalCards, requireRepo]);

  const saveProximity = useCallback(
    async (record: ProximityCredential) => {
      const next: ProximityCredential = record.enabled
        ? { ...record, suspendedForAccess: false }
        : { ...record, suspendedForAccess: true };
      upsertLocalProximity(next);
      try {
        await requireRepo().set('proximityCredentials', next.proximityId, next);
      } catch (err) {
        removeLocalProximity([next.proximityId]);
        throw err;
      }
    },
    [removeLocalProximity, requireRepo, upsertLocalProximity],
  );

  const removeProximity = useCallback(
    async (record: ProximityCredential): Promise<CredentialDeleteOutcome> => {
      const activeRepo = requireRepo();
      removeLocalProximity([record.proximityId]);
      const restore = () => upsertLocalProximity(record);
      let hardwareMessage = 'Bluetooth pairing deleted from the website.';
      const device = data.devices.find(
        (item) => item.entranceId === record.entranceId && item.capabilities.proximityEnrollment !== false,
      ) ?? data.devices.find((item) => item.capabilities.proximityEnrollment !== false);
      if (activeRepo.mode !== 'demo') {
        if (device) {
          const outcome = await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'proximity',
            target: 'single',
            bleAddress: record.bleAddress,
            waitForAck: false,
          });
          if (outcome.message) hardwareMessage = outcome.message;
        }
        // Keep the heartbeat inventory from re-importing this phone before the
        // controller has processed the delete command.
        await tombstoneProximity(
          [record.bleAddress],
          [record.entranceId, device?.entranceId ?? ''],
        );
      }
      try {
        await activeRepo.remove('proximityCredentials', record.proximityId);
      } catch (err) {
        restore();
        throw err;
      }
      void refresh();
      return { ok: true, message: hardwareMessage, simulated: activeRepo.mode === 'demo' };
    },
    [data.devices, refresh, removeLocalProximity, requireRepo, tombstoneProximity, upsertLocalProximity],
  );

  const clearProximity = useCallback(async (): Promise<CredentialDeleteOutcome> => {
    const activeRepo = requireRepo();
    const eligibleDevices = data.devices.filter(
      (item) => item.capabilities.proximityEnrollment !== false,
    );
    let queuedDevices = 0;
    if (activeRepo.mode !== 'demo') {
      for (const device of eligibleDevices) {
        await performCredentialDelete({
          repo: activeRepo,
          device,
          kind: 'proximity',
          target: 'all',
          waitForAck: false,
        });
        queuedDevices += 1;
      }
    }

    const removedIds = data.proximityCredentials.map((record) => record.proximityId);
    await activeRepo.clearCollection('proximityCredentials');
    removeLocalProximity(removedIds);

    // Tombstone every phone we knew about (database rows plus the controller's
    // last inventory) so an in-flight heartbeat cannot re-import a stale copy.
    const normalizeId = (value: string | undefined) =>
      String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    const clearedIds = [
      ...data.proximityCredentials.map((record) => normalizeId(record.bleAddress)),
      ...data.devices.flatMap((device) =>
        (device.inventory?.proximity ?? []).map((peer) => normalizeId(peer.id)),
      ),
    ].filter((id) => id.length >= 4);
    await tombstoneProximity(clearedIds, [
      ...data.proximityCredentials.map((record) => record.entranceId),
      ...eligibleDevices.map((device) => device.entranceId),
    ]);

    return {
      ok: true,
      message: activeRepo.mode === 'demo'
        ? 'All Bluetooth proximity pairings were cleared from the website.'
        : `All Bluetooth proximity pairings were cleared. ${queuedDevices} controller(s) were queued to erase their stored peers and bonds.`,
      simulated: activeRepo.mode === 'demo',
    };
  }, [data.devices, data.proximityCredentials, removeLocalProximity, requireRepo, tombstoneProximity]);

  const reconcileProximity = useCallback(async (): Promise<CredentialDeleteOutcome> => {
    const activeRepo = requireRepo();
    const validAssigneeIds = new Set([
      ...data.users.map((account) => account.uid),
      ...data.tenants.map((tenant) => tenant.tenantId),
    ]);
    const normalizeId = (value: string | undefined) =>
      String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    const isGhostProximity = (record: ProximityCredential): boolean => {
      if (record.assignedUserId && !validAssigneeIds.has(record.assignedUserId)) return true;
      if (!record.assignedUserId && record.role === 'unknown') {
        const label = (record.label ?? '').trim();
        if (/^Bluetooth Phone\b/i.test(label)) return true;
      }
      return false;
    };

    const ghostRecords = data.proximityCredentials.filter(isGhostProximity);
    const removeIds = new Set(ghostRecords.map((record) => record.proximityId));
    const keptRecords = data.proximityCredentials.filter(
      (record) => !removeIds.has(record.proximityId),
    );

    // Keep one row per BLE address and delete duplicate copies.
    const seenAddresses = new Set<string>();
    for (const record of keptRecords) {
      const id = normalizeId(record.bleAddress);
      if (!id) continue;
      if (seenAddresses.has(id)) removeIds.add(record.proximityId);
      else seenAddresses.add(id);
    }

    const keptIds = new Set(
      keptRecords
        .filter((record) => !removeIds.has(record.proximityId))
        .map((record) => normalizeId(record.bleAddress))
        .filter((id) => id.length >= 4),
    );

    const deletedGhostIds = new Set<string>();
    const tombstoneByEntrance = new Map<string, Set<string>>();
    const failedDevices = new Set<string>();

    for (const device of data.devices) {
      if (device.capabilities.proximityEnrollment === false) continue;
      const entrance = data.entrances.find((item) => item.entranceId === device.entranceId);
      const alreadyDeleted = new Set(
        (entrance?.deletedProximityIds ?? []).map((id) => normalizeId(id)),
      );
      const inventoryIds = [...new Set(
        (device.inventory?.proximity ?? [])
          .map((peer) => normalizeId(peer.id))
          .filter((id) => id.length >= 4),
      )];
      const deviceGhosts = inventoryIds.filter(
        (id) => !keptIds.has(id) && !alreadyDeleted.has(id),
      );
      if (deviceGhosts.length === 0) continue;

      let deletedHere = true;
      if (activeRepo.mode !== 'demo' && device.status !== 'online') {
        deletedHere = false;
      } else if (activeRepo.mode !== 'demo') {
        for (const id of deviceGhosts) {
          const outcome = await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'proximity',
            target: 'single',
            bleAddress: id,
          });
          if (outcome.ok) deletedGhostIds.add(id);
          else deletedHere = false;
        }
      } else {
        for (const id of deviceGhosts) deletedGhostIds.add(id);
      }
      if (!deletedHere) failedDevices.add(device.deviceName || device.deviceId);

      const bucket = tombstoneByEntrance.get(device.entranceId) ?? new Set<string>();
      for (const id of deviceGhosts) bucket.add(id);
      tombstoneByEntrance.set(device.entranceId, bucket);
    }

    for (const record of ghostRecords) {
      const id = normalizeId(record.bleAddress);
      if (!id || keptIds.has(id)) continue;
      const bucket = tombstoneByEntrance.get(record.entranceId) ?? new Set<string>();
      bucket.add(id);
      tombstoneByEntrance.set(record.entranceId, bucket);
    }

    let databaseFailed = false;
    if (removeIds.size > 0) {
      try {
        await activeRepo.removeMany('proximityCredentials', [...removeIds]);
      } catch {
        databaseFailed = true;
      }
      removeLocalProximity([...removeIds]);
    }

    if (tombstoneByEntrance.size > 0) {
      const targets = data.entrances.filter((entrance) =>
        tombstoneByEntrance.has(entrance.entranceId),
      );
      await persistEntranceUpdates(
        targets.map((entrance) => ({
          ...entrance,
          deletedProximityIds: [...new Set([
            ...(entrance.deletedProximityIds ?? []).map((id) => normalizeId(id)),
            ...(tombstoneByEntrance.get(entrance.entranceId) ?? []),
          ])],
        })),
      );
    }

    void refresh();

    const summary: string[] = [];
    if (deletedGhostIds.size > 0) {
      summary.push(
        `found and permanently deleted ${deletedGhostIds.size} ghost phone(s) from the controller and database`,
      );
    }
    if (removeIds.size > 0) {
      summary.push(`removed ${removeIds.size} stale, duplicate or ghost proximity record(s) from the database`);
    }
    if (failedDevices.size > 0) {
      summary.push(
        `could not delete the controller copy on ${[...failedDevices].join(', ')} (offline or unsupported firmware); it is hidden and will not be re-imported`,
      );
    }
    if (databaseFailed) {
      summary.push('the website database did not confirm the cleanup; the controller heartbeat retries it');
    }

    return {
      ok: failedDevices.size === 0 && !databaseFailed,
      message: summary.length === 0
        ? 'No ghost or stale proximity phones were found; nothing needed deleting.'
        : `Proximity reconcile: ${summary.join('; ')}.`,
      simulated: activeRepo.mode === 'demo',
    };
  }, [data.devices, data.entrances, data.proximityCredentials, data.tenants, data.users, persistEntranceUpdates, refresh, removeLocalProximity, requireRepo]);

  const reconcileFingerprints = useCallback(async (): Promise<CredentialDeleteOutcome> => {
    const activeRepo = requireRepo();
    const validAssigneeIds = new Set([
      ...data.users.map((account) => account.uid),
      ...data.tenants.map((tenant) => tenant.tenantId),
    ]);

    // A ghost fingerprint is an auto-imported template nobody claimed: generic
    // "Fingerprint N" label, no owner, no role. Reconcile deletes it from the
    // R307S sensor and the database instead of showing it in the list.
    const isGhostFingerprint = (record: FingerprintRecord): boolean => {
      if (!record.enabled) return false;
      if (record.assignedUserId) return false;
      if (record.role !== 'unknown') return false;
      const assigned = (record.assignedName ?? '').trim();
      if (assigned && assigned !== 'Unassigned') return false;
      return /^Fingerprint \d+$/i.test((record.label ?? '').trim());
    };

    const ghostRecords = data.fingerprintRecords.filter(
      (record) =>
        isGhostFingerprint(record) ||
        Boolean(record.assignedUserId && !validAssigneeIds.has(record.assignedUserId)),
    );

    const removeIds = new Set(ghostRecords.map((record) => record.recordId));
    const ghostRecordSlots = new Set(
      ghostRecords
        .map((record) => Number(record.sensorTemplateId))
        .filter((slot) => Number.isInteger(slot) && slot >= 1 && slot <= 127),
    );

    const keptRecords = data.fingerprintRecords.filter((record) => !removeIds.has(record.recordId));

    const seenSlots = new Set<number>();
    for (const record of keptRecords) {
      const slot = Number(record.sensorTemplateId);
      if (!Number.isInteger(slot)) continue;
      if (seenSlots.has(slot)) removeIds.add(record.recordId);
      else seenSlots.add(slot);
    }

    const keptSlots = new Set(
      keptRecords
        .filter((record) => !removeIds.has(record.recordId))
        .map((record) => Number(record.sensorTemplateId))
        .filter((slot) => Number.isInteger(slot) && slot >= 1 && slot <= 127),
    );

    const deletedGhostSlots = new Set<number>();
    const tombstoneByEntrance = new Map<string, Set<number>>();
    const failedDevices = new Set<string>();

    for (const device of data.devices) {
      const entrance = data.entrances.find((item) => item.entranceId === device.entranceId);
      const alreadyDeleted = new Set(entrance?.deletedFingerprintSlots ?? []);
      const inventorySlots = [...new Set(
        (device.inventory?.fingerprints ?? []).filter(
          (slot) => Number.isInteger(slot) && slot >= 1 && slot <= 127,
        ),
      )];
      const allDeviceGhosts = inventorySlots.filter((slot) => !keptSlots.has(slot));
      for (const slot of allDeviceGhosts) ghostRecordSlots.add(slot);

      // Slots purged by an earlier reconcile are already gone; do not ask the
      // sensor to delete them again or report them as new ghosts.
      const deviceGhosts = allDeviceGhosts.filter((slot) => !alreadyDeleted.has(slot));
      if (deviceGhosts.length === 0) continue;

      let deletedHere = true;
      if (activeRepo.mode !== 'demo' && device.status !== 'online') {
        deletedHere = false;
      } else if (activeRepo.mode !== 'demo' && !device.capabilities.fingerprintEnrollment) {
        deletedHere = false;
      } else if (activeRepo.mode !== 'demo') {
        for (const slot of deviceGhosts) {
          const outcome = await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'fingerprint',
            target: 'single',
            sensorTemplateId: slot,
          });
          if (outcome.ok) deletedGhostSlots.add(slot);
          else deletedHere = false;
        }
      } else {
        for (const slot of deviceGhosts) deletedGhostSlots.add(slot);
      }

      if (!deletedHere) failedDevices.add(device.deviceName || device.deviceId);

      const bucket = tombstoneByEntrance.get(device.entranceId) ?? new Set<number>();
      for (const slot of deviceGhosts) bucket.add(slot);
      tombstoneByEntrance.set(device.entranceId, bucket);
    }

    // Ghost rows the sensor no longer reports are marked as well, so a stale
    // sensor inventory cannot bring them back later.
    for (const record of ghostRecords) {
      const slot = Number(record.sensorTemplateId);
      if (!Number.isInteger(slot) || keptSlots.has(slot)) continue;
      const bucket = tombstoneByEntrance.get(record.entranceId) ?? new Set<number>();
      bucket.add(slot);
      tombstoneByEntrance.set(record.entranceId, bucket);
    }

    for (const record of data.fingerprintRecords) {
      const slot = Number(record.sensorTemplateId);
      if (ghostRecordSlots.has(slot) && !keptSlots.has(slot)) removeIds.add(record.recordId);
    }

    let databaseFailed = false;
    if (removeIds.size > 0) {
      try {
        await activeRepo.removeMany('fingerprintRecords', [...removeIds]);
      } catch {
        // The tombstone below still hides these rows and the heartbeat retries
        // the deletion, but the reconcile must not report a clean result.
        databaseFailed = true;
      }
      removeLocalFingerprints([...removeIds]);
    }

    if (tombstoneByEntrance.size > 0) {
      const targets = data.entrances.filter((entrance) =>
        tombstoneByEntrance.has(entrance.entranceId),
      );
      await persistEntranceUpdates(
        targets.map((entrance) => ({
          ...entrance,
          deletedFingerprintSlots: [...new Set([
            ...(entrance.deletedFingerprintSlots ?? []),
            ...(tombstoneByEntrance.get(entrance.entranceId) ?? []),
          ])],
        })),
      );
    }

    void refresh();

    const summary: string[] = [];
    if (deletedGhostSlots.size > 0) {
      summary.push(
        `found and permanently deleted ${deletedGhostSlots.size} ghost fingerprint(s) from the R307S sensor and database`,
      );
    }
    if (removeIds.size > 0) {
      summary.push(`removed ${removeIds.size} stale, duplicate or ghost fingerprint record(s) from the database`);
    }
    if (failedDevices.size > 0) {
      summary.push(
        `could not delete the sensor copy on ${[...failedDevices].join(', ')} (offline or unsupported firmware); it is hidden and will not be re-imported`,
      );
    }
    if (databaseFailed) {
      summary.push(
        'the website database did not confirm the cleanup; the controller heartbeat retries it',
      );
    }

    return {
      ok: failedDevices.size === 0 && !databaseFailed,
      message: summary.length === 0
        ? 'No ghost or stale fingerprints were found; nothing needed deleting.'
        : `Fingerprint reconcile: ${summary.join('; ')}.`,
      simulated: activeRepo.mode === 'demo',
    };
  }, [data.devices, data.entrances, data.fingerprintRecords, data.users, data.tenants, persistEntranceUpdates, refresh, removeLocalFingerprints, requireRepo]);

  const saveTenant = useCallback(
    async (tenant: Tenant) => {
      // The role chosen in the user form is the person's access category. It
      // belongs on the tenancy (which exists before the sign-in account) and on
      // every profile already linked to that person, so access logs resolve the
      // role from the live profile and new events never fall back to Tenant.
      const role = tenant.role ?? 'tenant';
      const email = tenant.email.trim().toLowerCase();
      // A saved end date in the past makes the tenancy Expired even when nobody
      // pressed a switch. Changing the end date to a future time is the explicit
      // extension: an automatically expired tenancy returns to Active, and
      // because its credentials were only blocked (never deleted) Remote, RFID
      // and Fingerprint work again. A disabled tenancy, an explicitly expired
      // one, and an unrelated edit that leaves the end date unchanged all keep
      // their current status.
      const previous = data.tenants.find((item) => item.tenantId === tenant.tenantId) ?? null;
      const accessEnded = hasTenantAccessEnded(tenant);
      const endDateChanged = Boolean(
        previous &&
          (tenant.validUntil !== previous.validUntil ||
            (tenant.noExpiry === true) !== (previous.noExpiry === true)),
      );
      const status: Tenant['status'] =
        accessEnded && tenant.status === 'active'
          ? 'expired'
          : !accessEnded &&
              tenant.status === 'expired' &&
              previous?.status === 'expired' &&
              endDateChanged
            ? 'active'
            : tenant.status;
      const savedTenant: Tenant = status === tenant.status ? tenant : { ...tenant, status };
      const roleChanges = data.users.filter(
        (account) =>
          account.role !== role &&
          // Never demote an existing owner through the user form.
          !(account.role === 'owner' && role !== 'owner') &&
          (account.tenantId === tenant.tenantId ||
            Boolean(email && account.email.trim().toLowerCase() === email)),
      );
      setData((prev) => ({
        ...prev,
        tenants: prev.tenants.some((item) => item.tenantId === savedTenant.tenantId)
          ? prev.tenants.map((item) =>
              item.tenantId === savedTenant.tenantId ? savedTenant : item,
            )
          : [...prev.tenants, savedTenant],
        users: roleChanges.length === 0
          ? prev.users
          : prev.users.map((account) =>
              roleChanges.some((changed) => changed.uid === account.uid)
                ? { ...account, role }
                : account,
            ),
      }));
      try {
        const repo = requireRepo();
        await repo.set('tenants', savedTenant.tenantId, savedTenant);
        await Promise.all(
          roleChanges.map((account) => repo.update('users', account.uid, { role })),
        );
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [data.users, data.tenants, refresh, requireRepo],
  );

  // Deleting a tenancy must not leave a half-connected profile behind: active
  // share links would keep working, credentials would keep opening the door and
  // the account would still claim a tenantId that no longer exists. This removes
  // the tenancy, revokes its links, disables its credentials and unlinks the
  // account, then refreshes so counts cannot go stale.
  const removeTenant = useCallback(
    async (tenantId: string) => {
      const activeRepo = requireRepo();
      if (!data.tenants.some((tenant) => tenant.tenantId === tenantId)) {
        throw new Error('That tenancy no longer exists.');
      }

      const linkedUsers = data.users.filter((account) => account.tenantId === tenantId);
      const linkedUserIds = new Set(linkedUsers.map((account) => account.uid));
      const activeLinks = data.invitations.filter(
        (invitation) => invitation.tenantId === tenantId && invitation.status !== 'revoked',
      );
      const linkedCards = data.rfidCards.filter(
        (card) => card.assignedUserId && linkedUserIds.has(card.assignedUserId) && card.enabled,
      );
      const linkedFingerprints = data.fingerprintRecords.filter(
        (record) => record.assignedUserId && linkedUserIds.has(record.assignedUserId) && record.enabled,
      );
      // Credentials linked straight to the tenancy itself. Deleting the tenancy
      // would orphan them (their assignee no longer exists), which is exactly
      // what made a later fingerprint/RFID Reconcile report a ghost. They are
      // removed from the hardware and the database along with the tenancy.
      const tenantCards = data.rfidCards.filter((card) => card.assignedUserId === tenantId);
      const tenantFingerprints = data.fingerprintRecords.filter(
        (record) => record.assignedUserId === tenantId,
      );
      const linkedProximities = data.proximityCredentials.filter(
        (record) => record.assignedUserId && linkedUserIds.has(record.assignedUserId) && record.enabled,
      );
      const tenantProximities = data.proximityCredentials.filter(
        (record) => record.assignedUserId === tenantId,
      );
      const unlinked = new Map(
        linkedUsers.map((account) => [
          account.uid,
          {
            tenantId: null,
            role: account.role === 'tenant' ? ('guest' as const) : account.role,
            remoteUnlockEnabled: false,
            extraPermissions: account.extraPermissions.filter(
              (permission) => permission !== 'device.remoteUnlock',
            ),
          },
        ]),
      );

      await Promise.all(
        activeLinks.map((invitation) =>
          activeRepo.update('invitations', invitation.invitationId, { status: 'revoked' }),
        ),
      );
      await Promise.all([
        ...linkedCards.map((card) => activeRepo.set('rfidCards', card.cardId, { ...card, enabled: false })),
        ...linkedFingerprints.map((record) =>
          activeRepo.set('fingerprintRecords', record.recordId, { ...record, enabled: false }),
        ),
        ...linkedProximities.map((record) =>
          activeRepo.set('proximityCredentials', record.proximityId, { ...record, enabled: false }),
        ),
        ...[...unlinked].map(([uid, patch]) => activeRepo.update('users', uid, patch)),
      ]);

      // Full cleanup for the tenancy's own credentials, in this order: queue the
      // controller delete, write the permanent markers, then drop the rows. The
      // marker is what keeps a heartbeat from re-importing the hardware copy
      // while the delete command is still queued, and the queue entry survives
      // a closed tab. Without this the rows stayed behind pointing at a tenancy
      // that no longer exists, so a manual Reconcile had to delete them.
      if (activeRepo.mode !== 'demo') {
        for (const card of tenantCards) {
          const device = findCredentialDevice(card.entranceId, 'rfidEnrollment');
          if (!device) continue;
          await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'rfid',
            target: 'single',
            uid: card.uid,
            waitForAck: false,
          });
        }
        for (const record of tenantFingerprints) {
          const device = findCredentialDevice(record.entranceId, 'fingerprintEnrollment');
          if (!device) continue;
          await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'fingerprint',
            target: 'single',
            sensorTemplateId: Number(record.sensorTemplateId),
            waitForAck: false,
          });
        }
        for (const record of tenantProximities) {
          const device = data.devices.find(
            (item) => item.entranceId === record.entranceId && item.capabilities.proximityEnrollment !== false,
          ) ?? data.devices.find((item) => item.capabilities.proximityEnrollment !== false);
          if (!device) continue;
          await performCredentialDelete({
            repo: activeRepo,
            device,
            kind: 'proximity',
            target: 'single',
            bleAddress: record.bleAddress,
            waitForAck: false,
          });
        }
      }
      await tombstoneCards(tenantCards.map((card) => card.uid));
      await tombstoneFingerprints(
        tenantFingerprints.map((record) => Number(record.sensorTemplateId)),
      );
      await tombstoneProximity(tenantProximities.map((record) => record.bleAddress));
      await Promise.all([
        ...tenantCards.map((card) => activeRepo.remove('rfidCards', card.cardId)),
        ...tenantFingerprints.map((record) =>
          activeRepo.remove('fingerprintRecords', record.recordId),
        ),
        ...tenantProximities.map((record) =>
          activeRepo.remove('proximityCredentials', record.proximityId),
        ),
      ]);

      await activeRepo.remove('tenants', tenantId);

      const revokedIds = new Set(activeLinks.map((invitation) => invitation.invitationId));
      const cardIds = new Set(linkedCards.map((card) => card.cardId));
      const fingerprintIds = new Set(linkedFingerprints.map((record) => record.recordId));
      const tenantCardIds = new Set(tenantCards.map((card) => card.cardId));
      const tenantFingerprintIds = new Set(tenantFingerprints.map((record) => record.recordId));
      const linkedProximityIds = new Set(linkedProximities.map((record) => record.proximityId));
      const tenantProximityIds = new Set(tenantProximities.map((record) => record.proximityId));
      setData((prev) => ({
        ...prev,
        tenants: prev.tenants.filter((tenant) => tenant.tenantId !== tenantId),
        invitations: prev.invitations.map((invitation) =>
          revokedIds.has(invitation.invitationId) ? { ...invitation, status: 'revoked' } : invitation,
        ),
        rfidCards: prev.rfidCards
          .filter((card) => !tenantCardIds.has(card.cardId))
          .map((card) =>
            cardIds.has(card.cardId) ? { ...card, enabled: false } : card,
          ),
        fingerprintRecords: prev.fingerprintRecords
          .filter((record) => !tenantFingerprintIds.has(record.recordId))
          .map((record) =>
            fingerprintIds.has(record.recordId) ? { ...record, enabled: false } : record,
          ),
        proximityCredentials: prev.proximityCredentials
          .filter((record) => !tenantProximityIds.has(record.proximityId))
          .map((record) =>
            linkedProximityIds.has(record.proximityId) ? { ...record, enabled: false } : record,
          ),
        users: prev.users.map((account) => {
          const patch = unlinked.get(account.uid);
          return patch ? { ...account, ...patch } : account;
        }),
      }));
      void refresh();
    },
    [
      data.devices,
      data.fingerprintRecords,
      data.invitations,
      data.proximityCredentials,
      data.rfidCards,
      data.tenants,
      data.users,
      findCredentialDevice,
      refresh,
      requireRepo,
      tombstoneCards,
      tombstoneFingerprints,
      tombstoneProximity,
    ],
  );

  // Removing a person removes everything that grants them access: the profile,
  // its tenancy, every share key issued to or for that person, and the RFID
  // cards and fingerprints enrolled on their behalf. The rows are deleted, not
  // merely switched off, so nothing can survive in Share Key, Manage RFID or
  // Manage Fingerprints and reappear after a reload.
  const deleteUser = useCallback(
    async (uid: string) => {
      const activeRepo = requireRepo();
      const account = data.users.find((item) => item.uid === uid);
      if (!account) throw new Error('That user no longer exists.');
      if (currentUser?.uid === uid) {
        throw new Error('You cannot delete the account you are signed in with.');
      }

      const tenant = account.tenantId
        ? data.tenants.find((item) => item.tenantId === account.tenantId) ?? null
        : null;
      // Links bound to the account always go with it. A tenancy's links only go
      // when this was its last member, so another member's key is not removed.
      const lastOfTenant = Boolean(
        tenant &&
          !data.users.some(
            (item) => item.uid !== uid && item.tenantId === tenant.tenantId,
          ),
      );
      const links = data.invitations.filter(
        (invitation) =>
          invitation.recipientUserId === uid ||
          Boolean(tenant && lastOfTenant && invitation.tenantId === tenant.tenantId),
      );
      const cards = data.rfidCards.filter(
        (card) =>
          card.assignedUserId === uid ||
          Boolean(tenant && lastOfTenant && card.assignedUserId === tenant.tenantId),
      );
      const fingerprints = data.fingerprintRecords.filter(
        (record) =>
          record.assignedUserId === uid ||
          Boolean(tenant && lastOfTenant && record.assignedUserId === tenant.tenantId),
      );
      const proximities = data.proximityCredentials.filter(
        (record) =>
          record.assignedUserId === uid ||
          Boolean(tenant && lastOfTenant && record.assignedUserId === tenant.tenantId),
      );
      const linkIds = links.map((invitation) => invitation.invitationId);
      const cardIds = cards.map((card) => card.cardId);
      const fingerprintIds = fingerprints.map((record) => record.recordId);
      const proximityIds = proximities.map((record) => record.proximityId);
      const dropTenant = lastOfTenant ? tenant : null;

      // The person, their share keys and their credentials leave the screens on
      // the tap, not after the database round trip.
      const removedLinks = new Set(linkIds);
      const removedCards = new Set(cardIds);
      const removedFingerprints = new Set(fingerprintIds);
      const removedProximities = new Set(proximityIds);
      setData((prev) => ({
        ...prev,
        users: prev.users.filter((item) => item.uid !== uid),
        tenants: dropTenant
          ? prev.tenants.filter((item) => item.tenantId !== dropTenant.tenantId)
          : prev.tenants,
        invitations: prev.invitations.filter((item) => !removedLinks.has(item.invitationId)),
        rfidCards: prev.rfidCards.filter((card) => !removedCards.has(card.cardId)),
        fingerprintRecords: prev.fingerprintRecords.filter(
          (record) => !removedFingerprints.has(record.recordId),
        ),
        proximityCredentials: prev.proximityCredentials.filter(
          (record) => !removedProximities.has(record.proximityId),
        ),
      }));

      try {
        // Permanent deletion markers go in first. The heartbeat uses them to
        // refuse a hardware copy that still exists, to remove any row a stale
        // inventory report re-imports, and to queue the delete command on the
        // controller. Without them a controller that was offline (or slow to
        // acknowledge) at deletion time re-imports the card/fingerprint as a
        // ghost, which is why a manual reconcile used to be required.
        const credentialEntranceIds = [
          ...new Set(
            [
              ...cards.map((card) => card.entranceId),
              ...fingerprints.map((record) => record.entranceId),
              ...proximities.map((record) => record.entranceId),
            ].filter((id) => id.length > 0),
          ),
        ];
        // Sequential on purpose: both helpers merge into the stored entrance
        // markers, and running them together could still leave a write race on
        // a slow connection. The card marker must land before the rows below are
        // removed so the next heartbeat can never re-import them.
        await tombstoneCards(
          cards.map((card) => card.uid),
          credentialEntranceIds,
        );
        await tombstoneFingerprints(
          fingerprints.map((record) => Number(record.sensorTemplateId)),
          credentialEntranceIds,
        );
        await tombstoneProximity(
          proximities.map((record) => record.bleAddress),
          credentialEntranceIds,
        );

        // Queue the controller deletions before the rows disappear. Waiting for
        // the next heartbeat alone meant an offline or slow-to-report controller
        // kept its copy, and the later Reconcile had to find it. The queue entry
        // is durable (the heartbeat retries it) and the marker above blocks the
        // credential in the meantime, so the delete is complete end to end.
        if (activeRepo.mode !== 'demo') {
          for (const card of cards) {
            const device = findCredentialDevice(card.entranceId, 'rfidEnrollment');
            if (!device) continue;
            await performCredentialDelete({
              repo: activeRepo,
              device,
              kind: 'rfid',
              target: 'single',
              uid: card.uid,
              waitForAck: false,
            });
          }
          for (const record of fingerprints) {
            const device = findCredentialDevice(record.entranceId, 'fingerprintEnrollment');
            if (!device) continue;
            await performCredentialDelete({
              repo: activeRepo,
              device,
              kind: 'fingerprint',
              target: 'single',
              sensorTemplateId: Number(record.sensorTemplateId),
              waitForAck: false,
            });
          }
          for (const record of proximities) {
            const device = data.devices.find(
              (item) => item.entranceId === record.entranceId && item.capabilities.proximityEnrollment !== false,
            ) ?? data.devices.find((item) => item.capabilities.proximityEnrollment !== false);
            if (!device) continue;
            await performCredentialDelete({
              repo: activeRepo,
              device,
              kind: 'proximity',
              target: 'single',
              bleAddress: record.bleAddress,
              waitForAck: false,
            });
          }
        }

        // The profile delete cascades to the person's share keys, RFID cards,
        // fingerprints and tenancy in the database. These explicit deletes are
        // idempotent: they keep the browser correct even when the cascade
        // migration has not been applied to this project yet.
        await activeRepo.remove('users', uid);
        await Promise.all([
          linkIds.length > 0
            ? activeRepo.removeMany('invitations', linkIds)
            : Promise.resolve([]),
          // Remove by credential, not by visible record ID: the controller may
          // have imported the same UID or sensor slot under a second row, and
          // deleting only the visible ID used to leave that duplicate behind as
          // a ghost the next reconcile had to find again.
          ...cards.map((card) => activeRepo.remove('rfidCards', card.cardId)),
          ...fingerprints.map((record) => activeRepo.remove('fingerprintRecords', record.recordId)),
          ...proximities.map((record) => activeRepo.remove('proximityCredentials', record.proximityId)),
          dropTenant ? activeRepo.remove('tenants', dropTenant.tenantId) : Promise.resolve(),
        ]);
      } catch (err) {
        void refresh();
        throw err;
      }

      // The markers above are enough for the hardware: the heartbeat denies any
      // leftover copy and queues its deletion on the controller, so nothing is
      // left for an administrator to reconcile by hand.
      void refresh();
    },
    [
      currentUser,
      data.devices,
      data.fingerprintRecords,
      data.invitations,
      data.proximityCredentials,
      data.rfidCards,
      data.tenants,
      data.users,
      findCredentialDevice,
      refresh,
      requireRepo,
      tombstoneCards,
      tombstoneFingerprints,
      tombstoneProximity,
    ],
  );

  /**
   * Revokes or restores every access path a person holds without deleting the
   * profile, tenancy or share-key records. On revoke the account, its tenancy,
   * its share links and its enrolled credentials switch off together; on
   * restore the same records switch back on, so access works again immediately
   * instead of having to be recreated.
   */
  const setAccessState = useCallback(
    async (target: { uid?: string; tenantId?: string }, enabled: boolean) => {
      const activeRepo = requireRepo();
      const account = target.uid
        ? data.users.find((item) => item.uid === target.uid) ?? null
        : null;
      if (target.uid && !account) throw new Error('That user no longer exists.');
      if (!enabled && account && currentUser?.uid === account.uid) {
        throw new Error('You cannot revoke the access of the account you are signed in with.');
      }
      if (!enabled && account?.role === 'owner') {
        throw new Error('The owner account keeps full access. Change its role first.');
      }

      const tenantId = target.tenantId ?? account?.tenantId ?? null;
      const tenant = tenantId
        ? data.tenants.find((item) => item.tenantId === tenantId) ?? null
        : null;
      if (!account && !tenant) throw new Error('That tenancy no longer exists.');
      if (enabled && tenant && hasTenantAccessEnded(tenant)) {
        throw new Error('This access period has ended. Extend the end date in Edit tenancy before restoring access.');
      }

      const affectedUids = new Set<string>();
      if (account) affectedUids.add(account.uid);
      if (tenant) {
        for (const item of data.users) {
          if (item.tenantId === tenant.tenantId) affectedUids.add(item.uid);
        }
      }

      const links = data.invitations.filter(
        (invitation) =>
          Boolean(tenant && invitation.tenantId === tenant.tenantId) ||
          Boolean(invitation.recipientUserId && affectedUids.has(invitation.recipientUserId)),
      );
      const linkChanges = links.filter((invitation) =>
        enabled ? invitation.suspendedForAccess === true : invitation.status !== 'revoked',
      );
      // Credentials can be linked to an account or straight to its tenancy. Both
      // IDs are access subjects, so a revoke reaches tenancy-linked fingers and
      // cards; filtering only accounts left them enabled and unlocking.
      const credentialSubjects = new Set(affectedUids);
      if (tenant) credentialSubjects.add(tenant.tenantId);
      const cards = data.rfidCards.filter((card) =>
        card.assignedUserId ? credentialSubjects.has(card.assignedUserId) : false,
      );
      const cardChanges = cards.filter((card) =>
        enabled ? card.suspendedForAccess === true : card.enabled,
      );
      const fingerprints = data.fingerprintRecords.filter((record) =>
        record.assignedUserId ? credentialSubjects.has(record.assignedUserId) : false,
      );
      const fingerprintChanges = fingerprints.filter((record) =>
        enabled ? record.suspendedForAccess === true : record.enabled,
      );
      const proximities = data.proximityCredentials.filter((record) =>
        record.assignedUserId ? credentialSubjects.has(record.assignedUserId) : false,
      );
      const proximityChanges = proximities.filter((record) =>
        enabled ? record.suspendedForAccess === true : record.enabled,
      );
      // Restore also has to repair a half-revoked account: an older revocation
      // may have disabled the tenancy or cleared Remote Unlock without the
      // profile status changing. Revoke likewise clears a leftover permission.
      const accountChanges = data.users.filter(
        (item) =>
          affectedUids.has(item.uid) &&
          (enabled
            ? item.status === 'disabled' ||
              !item.remoteUnlockEnabled ||
              !item.extraPermissions.includes('device.remoteUnlock')
            : item.status === 'active' ||
              item.remoteUnlockEnabled ||
              item.extraPermissions.includes('device.remoteUnlock')),
      );
      const tenantNeedsChange = Boolean(
        tenant &&
          (enabled
            ? tenant.status === 'disabled' || !tenant.permissions.remoteUnlock
            : tenant.status === 'active' || tenant.permissions.remoteUnlock),
      );
      const tenantPatch: Partial<Tenant> | null = tenant && tenantNeedsChange
        ? {
            status: enabled ? 'active' : 'disabled',
            permissions: { ...tenant.permissions, remoteUnlock: enabled },
          }
        : null;

      const userPatch = (item: AppUser): Partial<AppUser> => {
        const extra = new Set(item.extraPermissions);
        if (enabled) extra.add('device.remoteUnlock');
        else extra.delete('device.remoteUnlock');
        return {
          status: enabled ? 'active' : 'disabled',
          remoteUnlockEnabled: enabled,
          extraPermissions: [...extra],
        };
      };
      const linkPatch = (invitation: Invitation): Partial<Invitation> => {
        if (!enabled) return { status: 'revoked', suspendedForAccess: true };
        const expired = !invitation.noExpiry && Date.parse(invitation.validUntil) <= Date.now();
        const status: Invitation['status'] = invitation.uses >= invitation.maxUses
          ? 'used'
          : expired
            ? 'expired'
            : 'active';
        return { status, suspendedForAccess: false };
      };
      const credentialPatch = (): Partial<RfidCard> =>
        enabled ? { enabled: true, suspendedForAccess: false } : { enabled: false, suspendedForAccess: true };
      const fingerprintPatch = (): Partial<FingerprintRecord> =>
        enabled ? { enabled: true, suspendedForAccess: false } : { enabled: false, suspendedForAccess: true };
      const proximityPatch = (): Partial<ProximityCredential> =>
        enabled ? { enabled: true, suspendedForAccess: false } : { enabled: false, suspendedForAccess: true };

      // Render the whole cascade on click; persistence follows in parallel.
      const linkPatches = new Map(linkChanges.map((item) => [item.invitationId, linkPatch(item)]));
      const accountPatches = new Map(accountChanges.map((item) => [item.uid, userPatch(item)]));
      const cardIds = new Set(cardChanges.map((card) => card.cardId));
      const fingerprintIds = new Set(fingerprintChanges.map((record) => record.recordId));
      const proximityIds = new Set(proximityChanges.map((record) => record.proximityId));
      setData((prev) => ({
        ...prev,
        users: prev.users.map((item) => {
          const patch = accountPatches.get(item.uid);
          return patch ? { ...item, ...patch } : item;
        }),
        tenants: tenant && tenantPatch
          ? prev.tenants.map((item) =>
              item.tenantId === tenant.tenantId ? { ...item, ...tenantPatch } : item,
            )
          : prev.tenants,
        invitations: prev.invitations.map((invitation) => {
          const patch = linkPatches.get(invitation.invitationId);
          return patch ? { ...invitation, ...patch } : invitation;
        }),
        rfidCards: prev.rfidCards.map((card) =>
          cardIds.has(card.cardId) ? { ...card, ...credentialPatch() } : card,
        ),
        fingerprintRecords: prev.fingerprintRecords.map((record) =>
          fingerprintIds.has(record.recordId) ? { ...record, ...fingerprintPatch() } : record,
        ),
        proximityCredentials: prev.proximityCredentials.map((record) =>
          proximityIds.has(record.proximityId) ? { ...record, ...proximityPatch() } : record,
        ),
      }));

      try {
        await Promise.all([
          ...accountChanges.map((item) => activeRepo.update('users', item.uid, userPatch(item))),
          ...(tenant && tenantPatch
            ? [activeRepo.set('tenants', tenant.tenantId, { ...tenant, ...tenantPatch })]
            : []),
          ...linkChanges.map((item) => activeRepo.update('invitations', item.invitationId, linkPatch(item))),
          ...cardChanges.map((card) =>
            activeRepo.set('rfidCards', card.cardId, { ...card, ...credentialPatch() }),
          ),
          ...fingerprintChanges.map((record) =>
            activeRepo.set('fingerprintRecords', record.recordId, { ...record, ...fingerprintPatch() }),
          ),
          ...proximityChanges.map((record) =>
            activeRepo.set('proximityCredentials', record.proximityId, { ...record, ...proximityPatch() }),
          ),
        ]);
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [
      currentUser,
      data.fingerprintRecords,
      data.invitations,
      data.proximityCredentials,
      data.rfidCards,
      data.tenants,
      data.users,
      refresh,
      requireRepo,
    ],
  );

  const setUserAccess = useCallback(
    (uid: string, enabled: boolean) => setAccessState({ uid }, enabled),
    [setAccessState],
  );

  const setTenantAccess = useCallback(
    (tenantId: string, enabled: boolean) => setAccessState({ tenantId }, enabled),
    [setAccessState],
  );

  /**
   * Revokes or restores exactly one access method for one person. Remote unlock
   * only changes the account's permission; RFID and fingerprint only suspend
   * the credentials assigned to that person. The profile, the tenancy and the
   * other two methods are left untouched, so each method can be managed on its
   * own and re-enabled later without re-enrolling anything.
   */
  const setUserMethodAccess = useCallback(
    async (uid: string, method: AccessMethod, enabled: boolean) => {
      const activeRepo = requireRepo();
      const account = data.users.find((item) => item.uid === uid);
      if (!account) throw new Error('That user no longer exists.');
      if (!enabled && currentUser?.uid === uid) {
        throw new Error('You cannot revoke your own access.');
      }
      if (!enabled && account.role === 'owner') {
        throw new Error('The owner account keeps full access. Change its role first.');
      }

      const tenant = account.tenantId
        ? data.tenants.find((item) => item.tenantId === account.tenantId) ?? null
        : null;
      if (enabled && tenant && hasTenantAccessEnded(tenant)) {
        throw new Error('This access period has ended. Extend the end date in Edit tenancy before restoring access.');
      }
      const tenantAccounts = tenant
        ? data.users.filter((item) => item.tenantId === tenant.tenantId)
        : [];
      // A share key belongs to the tenancy, so mirror a Remote Unlock change on
      // it only when this account is the tenancy's sole member. Otherwise one
      // tenant's switch would silently disable another tenant's key.
      const tenantPatch: Tenant | null = tenant && tenantAccounts.length <= 1
        ? { ...tenant, permissions: { ...tenant.permissions, remoteUnlock: enabled } }
        : null;

      // "Add user" creates a tenancy before the account claims the login, and
      // Manage RFID / Manage Fingerprints link credentials to either the account
      // or its tenancy. Both belong to the same person, so revoking a method on
      // the account must reach tenancy-linked credentials too; otherwise the
      // switch flips in Users while the fingerprint keeps unlocking.
      const subjectIds = new Set<string>([uid]);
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
      const cardChanges = method === 'rfid'
        ? cards.filter((card) => (enabled ? card.suspendedForAccess === true : card.enabled))
        : [];
      const fingerprintChanges = method === 'fingerprint'
        ? fingerprints.filter((record) =>
            enabled ? record.suspendedForAccess === true : record.enabled,
          )
        : [];
      const proximityChanges = method === 'proximity'
        ? proximities.filter((record) =>
            enabled ? record.suspendedForAccess === true : record.enabled,
          )
        : [];
      // A share key is a Remote grant, so the Remote switch and the links tied
      // to this person must move together. Links raised for this account are
      // always suspended; a tenancy-wide link only when this account is that
      // tenancy's sole member (otherwise a sibling's key would be revoked too).
      const links = method === 'remote'
        ? data.invitations.filter(
            (invitation) =>
              Boolean(invitation.recipientUserId && invitation.recipientUserId === uid) ||
              Boolean(
                tenant &&
                  tenantAccounts.length <= 1 &&
                  invitation.tenantId === tenant.tenantId,
              ),
          )
        : [];
      const linkChanges = links.filter((invitation) =>
        enabled ? invitation.suspendedForAccess === true : invitation.status !== 'revoked',
      );

      const extra = new Set(account.extraPermissions);
      if (enabled) extra.add('device.remoteUnlock');
      else extra.delete('device.remoteUnlock');
      const userPatch: Partial<AppUser> = {
        remoteUnlockEnabled: enabled,
        extraPermissions: [...extra],
      };
      const cardPatch: Partial<RfidCard> = enabled
        ? { enabled: true, suspendedForAccess: false }
        : { enabled: false, suspendedForAccess: true };
      const fingerprintPatch: Partial<FingerprintRecord> = enabled
        ? { enabled: true, suspendedForAccess: false }
        : { enabled: false, suspendedForAccess: true };
      const proximityPatch: Partial<ProximityCredential> = enabled
        ? { enabled: true, suspendedForAccess: false }
        : { enabled: false, suspendedForAccess: true };
      const linkPatch = (invitation: Invitation): Partial<Invitation> => {
        if (!enabled) return { status: 'revoked', suspendedForAccess: true };
        const expired = !invitation.noExpiry && Date.parse(invitation.validUntil) <= Date.now();
        const status: Invitation['status'] = invitation.uses >= invitation.maxUses
          ? 'used'
          : expired
            ? 'expired'
            : 'active';
        return { status, suspendedForAccess: false };
      };

      // Local first: the pill flips on click. Persistence follows in parallel
      // and a failed write reconciles from the database.
      const cardIds = new Set(cardChanges.map((card) => card.cardId));
      const fingerprintIds = new Set(fingerprintChanges.map((record) => record.recordId));
      const proximityIds = new Set(proximityChanges.map((record) => record.proximityId));
      const linkPatches = new Map(
        linkChanges.map((invitation) => [invitation.invitationId, linkPatch(invitation)]),
      );
      setData((prev) => ({
        ...prev,
        users: method === 'remote'
          ? prev.users.map((item) => (item.uid === uid ? { ...item, ...userPatch } : item))
          : prev.users,
        tenants: method === 'remote' && tenantPatch
          ? prev.tenants.map((item) =>
              item.tenantId === tenantPatch.tenantId ? tenantPatch : item,
            )
          : prev.tenants,
        rfidCards: prev.rfidCards.map((card) =>
          cardIds.has(card.cardId) ? { ...card, ...cardPatch } : card,
        ),
        fingerprintRecords: prev.fingerprintRecords.map((record) =>
          fingerprintIds.has(record.recordId) ? { ...record, ...fingerprintPatch } : record,
        ),
        proximityCredentials: prev.proximityCredentials.map((record) =>
          proximityIds.has(record.proximityId) ? { ...record, ...proximityPatch } : record,
        ),
        invitations: prev.invitations.map((invitation) => {
          const patch = linkPatches.get(invitation.invitationId);
          return patch ? { ...invitation, ...patch } : invitation;
        }),
      }));

      try {
        await Promise.all([
          ...(method === 'remote' ? [activeRepo.update('users', uid, userPatch)] : []),
          ...(method === 'remote' && tenantPatch
            ? [activeRepo.set('tenants', tenantPatch.tenantId, tenantPatch)]
            : []),
          ...linkChanges.map((invitation) =>
            activeRepo.update('invitations', invitation.invitationId, linkPatch(invitation)),
          ),
          ...cardChanges.map((card) =>
            activeRepo.set('rfidCards', card.cardId, { ...card, ...cardPatch }),
          ),
          ...fingerprintChanges.map((record) =>
            activeRepo.set('fingerprintRecords', record.recordId, { ...record, ...fingerprintPatch }),
          ),
          ...proximityChanges.map((record) =>
            activeRepo.set('proximityCredentials', record.proximityId, { ...record, ...proximityPatch }),
          ),
        ]);
      } catch (err) {
        void refresh();
        throw err;
      }
      // Restoring a method must also lift a permanent-deletion marker left on
      // the same UID/slot, or the credential stays on the deny-list despite
      // being switched back on.
      if (enabled) {
        await forgetCardTombstones(cardChanges.map((card) => card.uid));
        await forgetFingerprintTombstones(
          fingerprintChanges.map((record) => Number(record.sensorTemplateId)),
        );
      }
    },
    [
      currentUser,
      data.fingerprintRecords,
      data.invitations,
      data.proximityCredentials,
      data.rfidCards,
      data.tenants,
      data.users,
      forgetCardTombstones,
      forgetFingerprintTombstones,
      refresh,
      requireRepo,
    ],
  );

  /**
   * Per-method control for a person who exists as a tenancy but has not claimed
   * a sign-in account yet. Credentials assigned to the tenancy ID and to any
   * linked account are treated as one person, so a user created with "Add user"
   * can have RFID, fingerprint and Remote enabled or disabled independently.
   */
  const setTenantMethodAccess = useCallback(
    async (tenantId: string, method: AccessMethod, enabled: boolean) => {
      const activeRepo = requireRepo();
      const tenant = data.tenants.find((item) => item.tenantId === tenantId);
      if (!tenant) throw new Error('That user no longer exists.');
      if (enabled && hasTenantAccessEnded(tenant)) {
        throw new Error('This access period has ended. Extend the end date in Edit tenancy before restoring access.');
      }

      const linkedUsers = data.users.filter((account) => account.tenantId === tenantId);
      const subjectIds = new Set<string>([tenantId, ...linkedUsers.map((account) => account.uid)]);
      const cards = data.rfidCards.filter(
        (card) => card.assignedUserId && subjectIds.has(card.assignedUserId),
      );
      const fingerprints = data.fingerprintRecords.filter(
        (record) => record.assignedUserId && subjectIds.has(record.assignedUserId),
      );
      const proximities = data.proximityCredentials.filter(
        (record) => record.assignedUserId && subjectIds.has(record.assignedUserId),
      );
      const cardChanges = method === 'rfid'
        ? cards.filter((card) => (enabled ? card.suspendedForAccess === true : card.enabled))
        : [];
      const fingerprintChanges = method === 'fingerprint'
        ? fingerprints.filter((record) =>
            enabled ? record.suspendedForAccess === true : record.enabled,
          )
        : [];
      const proximityChanges = method === 'proximity'
        ? proximities.filter((record) =>
            enabled ? record.suspendedForAccess === true : record.enabled,
          )
        : [];
      // Every share key issued for this tenancy follows its Remote switch, so
      // Share Key and Users show one consistent state.
      const links = method === 'remote'
        ? data.invitations.filter((invitation) => invitation.tenantId === tenantId)
        : [];
      const linkChanges = links.filter((invitation) =>
        enabled ? invitation.suspendedForAccess === true : invitation.status !== 'revoked',
      );

      const tenantPatch: Tenant = {
        ...tenant,
        permissions: { ...tenant.permissions, remoteUnlock: enabled },
      };
      const userPatches = linkedUsers.map((account) => {
        const extra = new Set(account.extraPermissions);
        if (enabled) extra.add('device.remoteUnlock');
        else extra.delete('device.remoteUnlock');
        return {
          account,
          patch: { remoteUnlockEnabled: enabled, extraPermissions: [...extra] } as Partial<AppUser>,
        };
      });
      const cardPatch: Partial<RfidCard> = enabled
        ? { enabled: true, suspendedForAccess: false }
        : { enabled: false, suspendedForAccess: true };
      const fingerprintPatch: Partial<FingerprintRecord> = enabled
        ? { enabled: true, suspendedForAccess: false }
        : { enabled: false, suspendedForAccess: true };
      const proximityPatch: Partial<ProximityCredential> = enabled
        ? { enabled: true, suspendedForAccess: false }
        : { enabled: false, suspendedForAccess: true };
      const linkPatch = (invitation: Invitation): Partial<Invitation> => {
        if (!enabled) return { status: 'revoked', suspendedForAccess: true };
        const expired = !invitation.noExpiry && Date.parse(invitation.validUntil) <= Date.now();
        const status: Invitation['status'] = invitation.uses >= invitation.maxUses
          ? 'used'
          : expired
            ? 'expired'
            : 'active';
        return { status, suspendedForAccess: false };
      };

      const cardIds = new Set(cardChanges.map((card) => card.cardId));
      const fingerprintIds = new Set(fingerprintChanges.map((record) => record.recordId));
      const proximityIds = new Set(proximityChanges.map((record) => record.proximityId));
      const userIds = new Set(userPatches.map((entry) => entry.account.uid));
      const linkPatches = new Map(
        linkChanges.map((invitation) => [invitation.invitationId, linkPatch(invitation)]),
      );
      setData((prev) => ({
        ...prev,
        tenants: method === 'remote'
          ? prev.tenants.map((item) => (item.tenantId === tenantId ? tenantPatch : item))
          : prev.tenants,
        users: method === 'remote'
          ? prev.users.map((item) => {
              const entry = userPatches.find((candidate) => candidate.account.uid === item.uid);
              return userIds.has(item.uid) && entry ? { ...item, ...entry.patch } : item;
            })
          : prev.users,
        rfidCards: prev.rfidCards.map((card) =>
          cardIds.has(card.cardId) ? { ...card, ...cardPatch } : card,
        ),
        fingerprintRecords: prev.fingerprintRecords.map((record) =>
          fingerprintIds.has(record.recordId) ? { ...record, ...fingerprintPatch } : record,
        ),
        proximityCredentials: prev.proximityCredentials.map((record) =>
          proximityIds.has(record.proximityId) ? { ...record, ...proximityPatch } : record,
        ),
        invitations: prev.invitations.map((invitation) => {
          const patch = linkPatches.get(invitation.invitationId);
          return patch ? { ...invitation, ...patch } : invitation;
        }),
      }));

      try {
        await Promise.all([
          ...(method === 'remote' ? [activeRepo.set('tenants', tenantId, tenantPatch)] : []),
          ...userPatches.map((entry) =>
            activeRepo.update('users', entry.account.uid, entry.patch),
          ),
          ...linkChanges.map((invitation) =>
            activeRepo.update('invitations', invitation.invitationId, linkPatch(invitation)),
          ),
          ...cardChanges.map((card) =>
            activeRepo.set('rfidCards', card.cardId, { ...card, ...cardPatch }),
          ),
          ...fingerprintChanges.map((record) =>
            activeRepo.set('fingerprintRecords', record.recordId, { ...record, ...fingerprintPatch }),
          ),
          ...proximityChanges.map((record) =>
            activeRepo.set('proximityCredentials', record.proximityId, { ...record, ...proximityPatch }),
          ),
        ]);
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [
      data.fingerprintRecords,
      data.invitations,
      data.proximityCredentials,
      data.rfidCards,
      data.tenants,
      data.users,
      refresh,
      requireRepo,
    ],
  );

  const saveInvitation = useCallback(
    async (invitation: Invitation) => {
      setData((prev) => ({
        ...prev,
        invitations: prev.invitations.some((item) => item.invitationId === invitation.invitationId)
          ? prev.invitations.map((item) =>
              item.invitationId === invitation.invitationId ? invitation : item,
            )
          : [invitation, ...prev.invitations],
      }));
      try {
        await requireRepo().set('invitations', invitation.invitationId, invitation);
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [refresh, requireRepo],
  );

  const revokeInvitation = useCallback(
    async (invitationId: string) => {
      setData((prev) => ({
        ...prev,
        invitations: prev.invitations.map((item) =>
          item.invitationId === invitationId
            ? { ...item, status: 'revoked', suspendedForAccess: false }
            : item,
        ),
      }));
      try {
        await requireRepo().update('invitations', invitationId, {
          status: 'revoked',
          suspendedForAccess: false,
        });
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [refresh, requireRepo],
  );

  // Revoking keeps the audit row; deleting removes the token itself. Both are
  // needed: an owner may want either the record or the forwarded link gone.
  const deleteInvitation = useCallback(
    async (invitationId: string) => {
      setData((prev) => ({
        ...prev,
        invitations: prev.invitations.filter((item) => item.invitationId !== invitationId),
      }));
      try {
        await requireRepo().remove('invitations', invitationId);
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [refresh, requireRepo],
  );

  // Bulk delete for "Select all" in Share Key. The rows disappear at once and
  // every token is removed in one batched statement; a failure reconciles from
  // the database instead of leaving the list half-deleted.
  const deleteInvitations = useCallback(
    async (invitationIds: string[]) => {
      const ids = [...new Set(invitationIds)].filter(Boolean);
      if (ids.length === 0) return 0;
      const idSet = new Set(ids);
      setData((prev) => ({
        ...prev,
        invitations: prev.invitations.filter((item) => !idSet.has(item.invitationId)),
      }));
      try {
        await requireRepo().removeMany('invitations', ids);
        return ids.length;
      } catch (err) {
        void refresh();
        throw err;
      }
    },
    [refresh, requireRepo],
  );

  const requestUnlock = useCallback(
    async (deviceId: string, onQueued?: () => void): Promise<UnlockOutcome> => {
      const activeRepo = requireRepo();
      const user = currentUser;
      if (!user) throw new Error('Sign in required.');
      // Fail fast with a clear message; the request-unlock function repeats the
      // check against the server clock. This also covers demo mode, which has no
      // backend to enforce the window.
      const linkedTenant = user.tenantId
        ? data.tenants.find((t) => t.tenantId === user.tenantId) ?? null
        : null;
      const denial = tenantAccessDenial(linkedTenant);
      if (denial) throw new Error(TENANT_ACCESS_DENIAL_MESSAGES[denial]);
      const cached = devices.find((d) => d.deviceId === deviceId);
      // A fresh cached heartbeat is trustworthy, so the extra read is skipped.
      // That removes a full round trip from the tap-to-send path. When the
      // cached copy is missing or stale, read the current record so a
      // controller that just reconnected is not blocked by an old flag.
      let device: Device | null = cached ?? null;
      if (!device || !isDeviceFresh(device, DEVICE_CACHE_TRUST_MS)) {
        device = (await activeRepo.get('devices', deviceId).catch(() => null)) ?? device;
      }
      if (!device) throw new Error('Unknown controller.');
      const target = device;
      const entrance = data.entrances.find((e) => e.entranceId === target.entranceId);
      return performRemoteUnlock({
        repo: activeRepo,
        user,
        device: target,
        entranceName: entrance?.name ?? 'Entrance',
        onCommandQueued: onQueued ? () => onQueued() : undefined,
      }).finally(() => {
        // Refresh only what changed: controller state and the access log entry.
        void refreshDevices();
        void refreshEvents(true);
      });
    },
    [currentUser, devices, data.entrances, data.tenants, refreshDevices, refreshEvents, requireRepo],
  );

  const startEnrollment = useCallback(
    async (
      deviceId: string,
      kind: 'fingerprint' | 'rfid' | 'proximity',
      label: string,
      onCommandId?: (commandId: string) => void,
    ): Promise<EnrollmentOutcome> => {
      const activeRepo = requireRepo();
      const freshDevice = await activeRepo.get('devices', deviceId).catch(() => null);
      const device = freshDevice ?? data.devices.find((d) => d.deviceId === deviceId);
      if (!device) return { ok: false, message: 'Unknown controller.', simulated: false };
      // The caller saves the new record locally right after this resolves, so a
      // full reload here would only race the controller inventory import.
      return performEnrollment({ repo: activeRepo, device, kind, label, onCommandId });
    },
    [data.devices, requireRepo],
  );

  const createProximityLink = useCallback(
    async (
      deviceId: string,
      label: string,
      assignedUserId: string,
      assignedName: string,
      role: string,
    ): Promise<ProximityPairingLink> => {
      const activeRepo = requireRepo();
      const freshDevice = await activeRepo.get('devices', deviceId).catch(() => null);
      const device = freshDevice ?? data.devices.find((d) => d.deviceId === deviceId);
      if (!device) return { ok: false, message: 'Unknown controller.', simulated: false };
      return createProximityPairingLink({
        repo: activeRepo,
        device,
        label,
        assignedUserId,
        assignedName,
        role,
      });
    },
    [data.devices, requireRepo],
  );

  const resetDemoData = useCallback(async () => {
    const activeRepo = requireRepo();
    if (!activeRepo.resetDemo) throw new Error('Resetting sample data is only available in demo mode.');
    await activeRepo.resetDemo();
    await refresh();
  }, [refresh, requireRepo]);

  // Stable context values: consumers only re-render when the data they read
  // actually changes, instead of on every parent render.
  const authValue = useMemo<AuthValue>(
    () => ({
      mode: repo?.mode ?? (isDemoRuntime(repo) ? 'demo' : 'supabase'),
      ready: authReady,
      user: currentUser,
      tenant: currentTenant,
      signingIn,
      authError: bootError ?? authError,
      profilePending: Boolean(profilePending && !loading),
      demoMode: isDemoRuntime(repo),
      toggleRemoteUnlock,
      signIn,
      signInWithGoogle,
      signInAsDemo,
      signOut,
      resetPassword,
    }),
    [
      repo,
      authReady,
      currentUser,
      currentTenant,
      signingIn,
      bootError,
      authError,
      profilePending,
      loading,
      toggleRemoteUnlock,
      signIn,
      signInWithGoogle,
      signInAsDemo,
      signOut,
      resetPassword,
    ],
  );

  const dataValue = useMemo<DataValue>(
    () => ({
      ...data,
      devices,
      tenant: currentTenant,
      loading,
      error: bootError ?? error,
      refresh,
      refreshEvents,
      refreshDevices,
      removeAccessEvents,
      updateUser,
      toggleRemoteUnlock,
      saveDevice,
      saveCamera,
      removeCamera,
      saveRfidCard,
      removeRfidCard,
      clearRfidCards,
      reconcileRfidCards,
      saveFingerprint,
      removeFingerprint,
      clearFingerprints,
      reconcileFingerprints,
      saveProximity,
      removeProximity,
      clearProximity,
      reconcileProximity,
      saveTenant,
      removeTenant,
      deleteUser,
      setUserAccess,
      setTenantAccess,
      setUserMethodAccess,
      setTenantMethodAccess,
      saveInvitation,
      revokeInvitation,
      deleteInvitation,
      deleteInvitations,
      requestUnlock,
      setPartyMode,
      startEnrollment,
      createProximityLink,
      resetDemoData,
    }),
    [
      data,
      devices,
      currentTenant,
      loading,
      bootError,
      error,
      refresh,
      refreshEvents,
      refreshDevices,
      removeAccessEvents,
      updateUser,
      toggleRemoteUnlock,
      saveDevice,
      saveCamera,
      removeCamera,
      saveRfidCard,
      removeRfidCard,
      clearRfidCards,
      reconcileRfidCards,
      saveFingerprint,
      removeFingerprint,
      clearFingerprints,
      reconcileFingerprints,
      saveProximity,
      removeProximity,
      clearProximity,
      reconcileProximity,
      saveTenant,
      removeTenant,
      deleteUser,
      setUserAccess,
      setTenantAccess,
      setUserMethodAccess,
      setTenantMethodAccess,
      saveInvitation,
      revokeInvitation,
      deleteInvitation,
      deleteInvitations,
      requestUnlock,
      setPartyMode,
      startEnrollment,
      createProximityLink,
      resetDemoData,
    ],
  );

  return (
    <AuthContext.Provider value={authValue}>
      <DataContext.Provider value={dataValue}>{children}</DataContext.Provider>
    </AuthContext.Provider>
  );
}

function sameAccessEvents(a: AccessEvent[], b: AccessEvent[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      left.eventId !== right.eventId ||
      left.result !== right.result ||
      left.timestamp !== right.timestamp ||
      left.userName !== right.userName ||
      left.actorRole !== right.actorRole ||
      left.note !== right.note
    ) {
      return false;
    }
  }
  return true;
}

function isDemoRuntime(repo: Repository | null): boolean {
  if (repo) return repo.mode === 'demo';
  return configuredDemoMode;
}

function friendlyAuthError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  const message = err instanceof Error ? err.message : 'Sign-in failed.';
  const combined = `${code} ${message}`.toLowerCase();

  if (combined.includes('invalid_credentials') || combined.includes('invalid login credentials')) {
    return 'Email or password is incorrect.';
  }
  if (combined.includes('email_not_confirmed') || combined.includes('email not confirmed')) {
    return 'Please confirm your email address before signing in.';
  }
  if (combined.includes('user_banned') || combined.includes('user is banned')) {
    return 'This account has been disabled.';
  }
  if (combined.includes('rate limit') || combined.includes('too many requests')) {
    return 'Too many attempts. Please try again shortly.';
  }
  if (combined.includes('network')) {
    return 'Network error. Check your connection and try again.';
  }
  return message;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AppProvider');
  return ctx;
}

export function useData(): DataValue {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used inside AppProvider');
  return ctx;
}
