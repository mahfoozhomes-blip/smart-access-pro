import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Icon, Logo } from '../components/Icon';
import { Alert, Badge, Button, Card, Spinner } from '../components/ui';
import {
  PROXIMITY_BLE_CHARACTERISTIC_UUID,
  PROXIMITY_BLE_SERVICE_UUID,
  getProximityPairingStatus,
  loadProximityPairingSession,
  prepareProximityPairing,
  type ProximityPairingPrepared,
  type ProximityPairingSession,
} from '../services/proximityPairing';

type Outcome = {
  tone: 'info' | 'success' | 'warning' | 'danger';
  title: string;
  detail: string;
};

type BluetoothCharacteristic = {
  writeValue(value: Uint8Array): Promise<void>;
  readValue(): Promise<DataView>;
};

type BluetoothService = {
  getCharacteristic(uuid: string): Promise<BluetoothCharacteristic>;
};

type BluetoothGattServer = {
  connected: boolean;
  connect(): Promise<BluetoothGattServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BluetoothService>;
};

type BluetoothDevice = {
  name?: string;
  gatt?: BluetoothGattServer;
};

type BluetoothApi = {
  requestDevice(options: {
    filters: Array<{ services: string[] }>;
    optionalServices?: string[];
  }): Promise<BluetoothDevice>;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function bluetoothApi(): BluetoothApi | null {
  if (typeof navigator === 'undefined') return null;
  const api = (navigator as Navigator & { bluetooth?: BluetoothApi }).bluetooth;
  return api ?? null;
}

export function ProximityPairing() {
  const { token } = useParams<{ token: string }>();
  const mounted = useRef(true);
  const [session, setSession] = useState<ProximityPairingSession | null>(null);
  const [prepared, setPrepared] = useState<ProximityPairingPrepared | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'connecting' | 'waiting' | 'paired'>('idle');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    mounted.current = true;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, []);

  const pollPairingStatus = useCallback(
    async (commandId: string, fallbackName: string): Promise<boolean> => {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        await sleep(attempt < 10 ? 300 : 700);
        if (!mounted.current) return false;
        try {
          const status = await getProximityPairingStatus(token as string, commandId);
          if (status.status === 'paired') {
            setPhase('paired');
            setPrepared(null);
            setOutcome({
              tone: 'success',
              title: 'Bluetooth pairing complete',
              detail: `${status.assignedName || fallbackName} can now unlock the door automatically by Bluetooth proximity. This link cannot be used again.`,
            });
            return true;
          }
          if (status.status === 'failed') {
            setPhase('idle');
            setPrepared(null);
            setOutcome({
              tone: 'danger',
              title: 'Pairing was not confirmed',
              detail: status.errorCode
                ? `The controller reported: ${status.errorCode.replaceAll('-', ' ')}. Open the pairing window again and retry.`
                : 'The pairing request expired before the controller confirmed it. Open the pairing window again and retry.',
            });
            return false;
          }
        } catch {
          // A transient status read must not discard a pairing that may succeed.
        }
      }
      if (mounted.current) {
        setPhase('idle');
        setOutcome({
          tone: 'warning',
          title: 'Still waiting for the controller',
          detail: 'The phone connected, but the controller did not confirm in time. Check the door controller and try again.',
        });
      }
      return false;
    },
    [token],
  );

  const openWindow = useCallback(async () => {
    if (!token || busy) return;
    setPhase((current) => (current === 'paired' ? current : 'preparing'));
    setError(null);
    setOutcome(null);
    try {
      const result = await prepareProximityPairing(token);
      if (!mounted.current) return;
      if (result.completed) {
        setPrepared(result);
        setPhase('waiting');
        setOutcome({
          tone: 'info',
          title: 'Confirming pairing…',
          detail: 'The controller already paired. Saving the phone now.',
        });
        await pollPairingStatus(
          result.commandId,
          session?.assignedName ?? 'This phone',
        );
        return;
      }
      setPrepared(result);
      setPhase('idle');
      setOutcome({
        tone: 'info',
        title: result.delivered ? 'Pairing window open' : 'Pairing request sent',
        detail: result.delivered
          ? 'The lock is ready. Tap Connect and choose it in the browser list.'
          : 'The lock will advertise for 60 seconds. Tap Connect and choose the lock in the browser list.',
      });
    } catch (err) {
      if (!mounted.current) return;
      setPhase('idle');
      setOutcome({
        tone: 'danger',
        title: 'Could not open the pairing window',
        detail: err instanceof Error ? err.message : 'The pairing request failed.',
      });
    }
  }, [busy, pollPairingStatus, session?.assignedName, token]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!token) {
        setError('This pairing link is incomplete.');
        setLoading(false);
        return;
      }
      try {
        const next = await loadProximityPairingSession(token);
        if (!active || !mounted.current) return;
        setSession(next);
        setLoading(false);
        // Opening the page prepares the 60 second controller window so the
        // Connect button can call requestDevice directly inside the click.
        try {
          const result = await prepareProximityPairing(token);
          if (!active || !mounted.current) return;
          if (result.completed) {
            setPrepared(result);
            setPhase('waiting');
            setOutcome({
              tone: 'info',
              title: 'Confirming pairing…',
              detail: 'The controller already paired. Saving the phone now.',
            });
            await pollPairingStatus(result.commandId, next.assignedName);
            return;
          }
          setPrepared(result);
          setOutcome({
            tone: 'info',
            title: result.delivered ? 'Pairing window open' : 'Pairing request sent',
            detail: result.delivered
              ? 'The lock is ready. Tap Connect and choose it in the browser list.'
              : 'The lock will advertise for 60 seconds. Tap Connect and choose the lock in the browser list.',
          });
        } catch (prepareError) {
          if (!active || !mounted.current) return;
          setOutcome({
            tone: 'warning',
            title: 'Pairing window not open yet',
            detail: prepareError instanceof Error
              ? prepareError.message
              : 'Tap Open pairing window to try again.',
          });
        }
      } catch (err) {
        if (!active || !mounted.current) return;
        setError(err instanceof Error ? err.message : 'This pairing link could not be opened.');
        setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
    // The token is the only input; the helper callbacks are stable per token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const windowExpiresAt = prepared ? Date.parse(prepared.expiresAt) : 0;
  const remainingSeconds = Number.isFinite(windowExpiresAt)
    ? Math.max(0, Math.ceil((windowExpiresAt - now) / 1000))
    : 0;
  const windowOpen = Boolean(prepared) && remainingSeconds > 0;

  const connect = async () => {
    if (!token || !session || !prepared || busy || phase === 'paired') return;
    const api = bluetoothApi();
    if (!api) {
      setOutcome({
        tone: 'danger',
        title: 'Web Bluetooth is not available',
        detail: 'Open this link in Chrome on Android, or Chrome / Edge on a computer. Web Bluetooth needs HTTPS or localhost.',
      });
      return;
    }
    if (!windowOpen) {
      setOutcome({
        tone: 'warning',
        title: 'Pairing window closed',
        detail: 'Tap Open pairing window again, then tap Connect within 60 seconds.',
      });
      return;
    }

    setBusy(true);
    setOutcome({
      tone: 'info',
      title: 'Choose the lock',
      detail: 'Select the door controller from the browser list.',
    });
    let server: BluetoothGattServer | null = null;
    try {
      setPhase('connecting');
      const device = await api.requestDevice({
        filters: [{ services: [PROXIMITY_BLE_SERVICE_UUID] }],
        optionalServices: [PROXIMITY_BLE_SERVICE_UUID],
      });
      if (!device.gatt) throw new Error('The selected Bluetooth device does not offer GATT.');
      server = await device.gatt.connect();
      const service = await server.getPrimaryService(PROXIMITY_BLE_SERVICE_UUID);
      const characteristic = await service.getCharacteristic(PROXIMITY_BLE_CHARACTERISTIC_UUID);

      setOutcome({
        tone: 'info',
        title: 'Pairing with the controller…',
        detail: 'Sending the one-time pairing code now.',
      });
      await characteristic.writeValue(new TextEncoder().encode(`ENROLL:${prepared.pairingCode}`));
      let responseText = '';
      try {
        const response = await characteristic.readValue();
        responseText = new TextDecoder().decode(response).trim();
      } catch {
        // Some browsers block the read even after a successful write; the
        // server status below is authoritative.
      }
      if (responseText && !responseText.startsWith('OK:')) {
        throw new Error(
          responseText.startsWith('ERR:')
            ? 'The controller rejected the pairing code. Open the pairing window again and retry.'
            : 'The controller did not confirm the pairing. Keep the phone near the lock and retry.',
        );
      }

      setPhase('waiting');
      setOutcome({
        tone: 'info',
        title: 'Phone connected',
        detail: 'Waiting for the controller to report the pairing to the server…',
      });
      const paired = await pollPairingStatus(prepared.commandId, session.assignedName);
      if (paired) {
        try {
          server.disconnect();
        } catch {
          // The browser closes the link on its own when the page closes.
        }
      }
    } catch (err) {
      setPhase('idle');
      const rawName = (err as { name?: string } | null)?.name ?? '';
      const detail = rawName === 'NotFoundError'
        ? 'No lock was found. Make sure the controller is powered on, the pairing window is open, and retry.'
        : rawName === 'SecurityError'
          ? 'The browser blocked Bluetooth. Allow Bluetooth for this site and retry.'
          : err instanceof Error
            ? err.message
            : 'The Bluetooth connection failed.';
      setOutcome({ tone: 'danger', title: 'Could not connect', detail });
      try {
        server?.disconnect();
      } catch {
        // Ignore disconnect errors after a failed connect.
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <div className="min-h-full bg-navy-50">
      <header className="border-b border-white/10 bg-[#1b2536]">
        <div className="mx-auto flex max-w-lg items-center gap-2.5 px-5 py-4">
          <Logo className="h-8 w-8" />
          <div>
            <p className="text-[12.5px] font-semibold tracking-tight text-navy-900">Mahfooz Homes</p>
            <p className="text-[10.5px] text-navy-400">Bluetooth proximity pairing</p>
          </div>
          <Badge tone="brand" className="ml-auto">
            One-time link
          </Badge>
        </div>
      </header>

      <main className="mx-auto w-full max-w-lg px-4 py-6 sm:px-6">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-navy-500">
            <Spinner className="h-4 w-4" /> Checking this pairing link…
          </div>
        ) : error ? (
          <Card className="p-6 text-center">
            <span className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-coral-500/15 text-coral-300">
              <Icon name="alert" className="h-5 w-5" />
            </span>
            <h1 className="mt-3 text-lg font-semibold text-navy-900">Link unavailable</h1>
            <p className="mt-2 text-[13px] leading-relaxed text-navy-600">{error}</p>
            <p className="mt-3 text-[11.5px] leading-relaxed text-navy-400">
              Ask the owner to create a new pairing link from Manage Proximity.
            </p>
          </Card>
        ) : session ? (
          <div className="space-y-3">
            <Card className="overflow-hidden">
              <div className="bg-[#0D2547] px-6 py-7 text-center text-white">
                <span className="mx-auto inline-flex h-14 w-14 items-center justify-center rounded-full bg-white/10 text-white">
                  <Icon name="wifi" className="h-7 w-7" />
                </span>
                <p className="mt-3 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/50">
                  Bluetooth proximity access
                </p>
                <h1 className="mt-1 text-xl font-semibold">{session.assignedName}</h1>
                <p className="mt-1 text-[12.5px] text-white/65">
                  {session.entranceName} · {session.label || session.deviceName}
                </p>
              </div>

              <div className="space-y-4 p-5 sm:p-6">
                <div className="rounded-xl border border-white/10 bg-[#192234] px-4 py-3">
                  <p className="text-[12px] font-semibold text-navy-800">Pair this phone once</p>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-navy-500">
                    Tap Connect and choose <span className="font-semibold text-navy-700">{session.bleName}</span> in
                    the browser list. The phone is saved to your access profile, and this link stops working
                    after it is used.
                  </p>
                </div>

                {phase === 'paired' ? null : (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#192234] px-4 py-3">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-navy-400">
                        Pairing window
                      </p>
                      <p className="mt-0.5 text-[12.5px] text-navy-800">
                        {phase === 'preparing'
                          ? 'Opening the controller window…'
                          : windowOpen
                            ? `Open for ${remainingSeconds}s`
                            : 'Closed'}
                      </p>
                    </div>
                    {phase === 'preparing' ? (
                      <Spinner className="h-4 w-4 text-navy-400" />
                    ) : (
                      <span
                        className={
                          windowOpen
                            ? 'h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.9)]'
                            : 'h-2.5 w-2.5 rounded-full bg-navy-500'
                        }
                      />
                    )}
                  </div>
                )}

                {outcome && (
                  <Alert tone={outcome.tone} title={outcome.title}>
                    {outcome.detail}
                  </Alert>
                )}

                {phase === 'paired' ? (
                  <div className="flex h-16 w-full items-center justify-center gap-3 rounded-2xl bg-emerald-600/20 text-[15px] font-semibold text-emerald-100">
                    <Icon name="check" className="h-5 w-5" />
                    Paired
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void connect()}
                      disabled={!windowOpen || busy || phase === 'preparing'}
                      className={
                        windowOpen && !busy && phase !== 'preparing'
                          ? 'flex h-16 w-full items-center justify-center gap-3 rounded-2xl bg-brand-600 text-[15px] font-semibold text-white shadow-card transition hover:bg-brand-700 active:scale-[0.99]'
                          : 'flex h-16 w-full items-center justify-center gap-3 rounded-2xl bg-navy-100 text-[15px] font-semibold text-navy-400'
                      }
                    >
                      {busy || phase === 'preparing' ? (
                        <>
                          <Spinner className="h-4 w-4" />
                          {phase === 'connecting'
                            ? 'Connecting…'
                            : phase === 'waiting'
                              ? 'Waiting for controller…'
                              : 'Opening pairing window…'}
                        </>
                      ) : (
                        <>
                          <Icon name="wifi" className="h-5 w-5" />
                          Connect
                        </>
                      )}
                    </button>
                    {!windowOpen && phase !== 'preparing' && (
                      <Button
                        variant="secondary"
                        fullWidth
                        onClick={() => void openWindow()}
                        disabled={busy}
                      >
                        Open pairing window again
                      </Button>
                    )}
                  </>
                )}

                <p className="text-center text-[11px] leading-relaxed text-navy-400">
                  Use Chrome on Android, or Chrome / Edge on a computer. Bluetooth must be on and the page
                  must be open over HTTPS. After pairing, you do not need to keep this page open. The lock
                  detects your phone automatically at close range.
                </p>
              </div>
            </Card>

            <p className="px-2 text-center text-[10.5px] leading-relaxed text-navy-400">
              This link is private and works only once. It expires 15 minutes after the owner creates it.
            </p>
          </div>
        ) : null}
      </main>
    </div>
  );
}
