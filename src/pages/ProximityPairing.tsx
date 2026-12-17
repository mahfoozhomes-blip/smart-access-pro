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
  addEventListener?(type: 'gattserverdisconnected', listener: () => void): void;
  removeEventListener?(type: 'gattserverdisconnected', listener: () => void): void;
};

type BluetoothApi = {
  requestDevice(options: {
    filters: Array<{ services: string[] }>;
    optionalServices?: string[];
  }): Promise<BluetoothDevice>;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const clockStamp = () => new Date().toISOString().slice(11, 23);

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
  const [steps, setSteps] = useState<string[]>([]);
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
      // Wait longer than the 90 s pairing window plus acknowledgement grace.
      for (let attempt = 0; attempt < 160; attempt += 1) {
        await sleep(attempt < 10 ? 300 : 750);
        if (!mounted.current) return false;
        try {
          const status = await getProximityPairingStatus(token as string, commandId);
          if (status.status === 'paired') {
            console.info('[BLE ' + clockStamp() + '] controller reported paired (ack)', status.proximityId ?? status.bleAddress ?? '');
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
            console.warn('[BLE ' + clockStamp() + '] controller reported failed (ack)', status.errorCode ?? '');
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
          : 'The lock will advertise for 90 seconds. Tap Connect and choose the lock in the browser list.',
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
        // Opening the page prepares the 90 second controller window so the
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
              : 'The lock will advertise for 90 seconds. Tap Connect and choose the lock in the browser list.',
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
    console.info(
      '[BLE] origin=' + window.location.origin +
        ' secureContext=' + String(window.isSecureContext) +
        ' bluetoothApi=' + String(Boolean(api)),
    );
    if (!api) {
      setOutcome({
        tone: 'danger',
        title: 'Web Bluetooth is not available',
        detail: `This page (${window.location.origin}) cannot use Bluetooth here. Web Bluetooth needs HTTPS or localhost. Open the link in Chrome on Android, or Chrome / Edge on a computer.`,
      });
      return;
    }
    if (!windowOpen) {
      setOutcome({
        tone: 'warning',
        title: 'Pairing window closed',
        detail: 'Tap Open pairing window again, then tap Connect within 90 seconds.',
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
    let disconnectedHandler: (() => void) | null = null;
    let chosenDevice: BluetoothDevice | null = null;
    let stage: 'choosing' | 'connecting' | 'discovering' | 'writing' | 'waiting' = 'choosing';
    const startedAt = Date.now();
    const lines: string[] = [];
    setSteps([]);
    const step = (message: string, detail?: unknown) => {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
      const line = `+${elapsed}s ${message}`;
      lines.push(line);
      if (mounted.current) setSteps([...lines]);
      if (detail === undefined) console.info(`[BLE +${elapsed}s ${clockStamp()}] ${message}`);
      else console.info(`[BLE +${elapsed}s ${clockStamp()}] ${message}`, detail);
    };
    const errorName = (err: unknown) => (err as { name?: string } | null)?.name ?? '';
    const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
    try {
      setPhase('connecting');
      step('opening device chooser');
      chosenDevice = await api.requestDevice({
        filters: [{ services: [PROXIMITY_BLE_SERVICE_UUID] }],
        optionalServices: [PROXIMITY_BLE_SERVICE_UUID],
      });
      const device = chosenDevice;
      step(`device chosen: ${device.name ?? '(no name)'}`);
      const gatt = device.gatt;
      if (!gatt) throw new Error('The selected Bluetooth device does not offer GATT.');
      server = gatt;
      disconnectedHandler = () => {
        step(`gattserverdisconnected event (connected=${gatt.connected ? 'true' : 'false'})`);
      };
      device.addEventListener?.('gattserverdisconnected', disconnectedHandler);

      // Chrome can resolve gatt.connect() before the link is ready, and the
      // link can drop right after connect. Wait briefly, then retry cleanly.
      const ensureGatt = async (label: string, attempt: number): Promise<BluetoothGattServer> => {
        if (!gatt.connected) {
          step(`${label}: gatt.connect() (attempt ${attempt})`);
          await gatt.connect();
        } else {
          step(`${label}: GATT already connected (attempt ${attempt})`);
          return gatt;
        }
        for (let wait = 0; wait < 10 && gatt.connected; wait += 1) {
          await sleep(60);
        }
        if (gatt.connected) {
          // Short stabilization delay before ATT requests.
          await sleep(150);
        }
        if (!gatt.connected) {
          const err = new Error('GATT server disconnected right after connect.');
          err.name = 'NetworkError';
          throw err;
        }
        return gatt;
      };

      const discover = async (): Promise<BluetoothCharacteristic> => {
        let lastError: unknown = null;
        for (let attempt = 1; attempt <= 6; attempt += 1) {
          if (!mounted.current) throw new Error('Pairing was cancelled.');
          try {
            const activeGatt = await ensureGatt('discovery', attempt);
            await sleep(attempt === 1 ? 150 : 250 + attempt * 100);
            if (!activeGatt.connected) {
              const err = new Error('GATT server disconnected before service discovery.');
              err.name = 'NetworkError';
              throw err;
            }
            step(`service discovery start (attempt ${attempt})`);
            const service = await activeGatt.getPrimaryService(PROXIMITY_BLE_SERVICE_UUID);
            step(`pairing service found (attempt ${attempt})`);
            await sleep(80);
            if (!activeGatt.connected) {
              const err = new Error('GATT server disconnected before characteristic discovery.');
              err.name = 'NetworkError';
              throw err;
            }
            step(`characteristic discovery start (attempt ${attempt})`);
            const characteristic = await service.getCharacteristic(PROXIMITY_BLE_CHARACTERISTIC_UUID);
            step(`pairing characteristic found (attempt ${attempt})`);
            return characteristic;
          } catch (err) {
            lastError = err;
            step(`discovery failed (attempt ${attempt}): ${errorName(err) || 'Error'} ${errorMessage(err)}`);
            if (attempt >= 6) break;
            await sleep(300 + attempt * 250);
          }
        }
        throw lastError instanceof Error ? lastError : new Error('GATT service discovery failed.');
      };

      stage = 'discovering';
      let characteristic = await discover();
      stage = 'writing';

      setOutcome({
        tone: 'info',
        title: 'Pairing with the controller…',
        detail: 'Sending the one-time pairing code now. Accept the Bluetooth pairing prompt if the phone shows one.',
      });

      // Bonding can briefly interrupt the first write, and a write sent before
      // encryption finishes can be dropped without an error. Exchange the
      // pairing code and reply in rounds: if the reply is still WAITING or
      // empty, rewrite the same code on the encrypted link and read again.
      const codePayload = new TextEncoder().encode(`ENROLL:${prepared.pairingCode}`);
      let responseText = '';
      let lastError: unknown = null;
      for (let round = 1; round <= 6; round += 1) {
        try {
          if (!gatt.connected) {
            step(`GATT disconnected; reconnecting for pairing round ${round}`);
            characteristic = await discover();
            stage = 'writing';
          }
          step(`encrypted write of pairing code (round ${round})`);
          await characteristic.writeValue(codePayload);
          step('pairing code written');
          lastError = null;

          await sleep(200);
          if (!gatt.connected) {
            step(`GATT disconnected after write; reconnecting (round ${round})`);
            characteristic = await discover();
            stage = 'writing';
          }
          step(`encrypted read of pairing reply (round ${round})`);
          const response = await characteristic.readValue();
          responseText = new TextDecoder().decode(response).trim();
          step(`pairing reply read: ${responseText || '(empty)'}`);
          if (responseText.startsWith('OK:') || responseText.startsWith('ERR:')) break;
          step(`pairing reply not final (${responseText || 'empty'}); rewriting pairing code`);
        } catch (err) {
          lastError = err;
          const name = errorName(err);
          step(`pairing round ${round} failed: ${name || 'Error'} ${errorMessage(err)}`);
          const retryable =
            name === 'NetworkError' || name === 'SecurityError' || name === 'InvalidStateError' || name === '';
          if (!retryable) break;
          try {
            step('reconnecting and rediscovering service for retry');
            characteristic = await discover();
            stage = 'writing';
          } catch (reconnectErr) {
            step(`reconnect for retry failed: ${errorName(reconnectErr) || 'Error'} ${errorMessage(reconnectErr)}`);
          }
        }
        await sleep(400 + round * 250);
      }
      if (responseText.startsWith('ERR:')) {
        throw new Error('The controller rejected the pairing code. Open the pairing window again and retry.');
      }
      if (responseText.startsWith('OK:')) {
        step('pairing reply accepted by controller: ' + responseText);
      } else if (lastError && !responseText) {
        throw lastError;
      } else if (responseText) {
        // The write succeeded, so let the server status confirm the pairing.
        // A stale read (for example "WAITING") must not report a false failure.
        step('pairing reply was not final; waiting for controller status: ' + responseText);
      }

      setPhase('waiting');
      setOutcome({
        tone: 'info',
        title: 'Phone connected',
        detail: 'Waiting for the controller to report the pairing to the server…',
      });
      stage = 'waiting';
      step('waiting for controller acknowledgement (server status)');
      const paired = await pollPairingStatus(prepared.commandId, session.assignedName);
      void paired;
      try {
        server.disconnect();
      } catch {
        // The browser closes the link on its own when the page closes.
      }
    } catch (err) {
      setPhase('idle');
      const rawName = errorName(err);
      const rawMessage = errorMessage(err);
      step(`FAILED at ${stage}: ${rawName || 'Error'} ${rawMessage}`);
      console.error('[BLE ' + clockStamp() + '] failed', { stage, name: rawName, message: rawMessage, error: err });
      let title = 'Could not connect';
      let detail: string;
      if (/localhost/i.test(rawMessage)) {
        title = 'Local server not found';
        detail = `The browser reported "${rawMessage}". Open the pairing link on HTTPS, or on localhost, in Chrome / Edge and retry.`;
      } else if (stage === 'choosing') {
        if (rawName === 'NotFoundError') {
          detail = 'No lock was found, or the Bluetooth selection was cancelled. Make sure the controller is powered on and the pairing window is open, then retry.';
        } else if (rawName === 'SecurityError') {
          detail = 'The browser blocked Bluetooth. Allow Bluetooth for this site and retry.';
        } else {
          detail = rawMessage || 'The Bluetooth selection failed.';
        }
      } else if (stage === 'discovering' && rawName === 'NotFoundError') {
        title = 'Pairing service not found';
        detail = 'The lock connected, but the browser could not find its pairing service after several retries. Move the phone closer to the lock, turn Bluetooth off and on to clear the phone cache, then retry.';
      } else if (stage === 'discovering') {
        title = 'Pairing service not found';
        detail = `${rawMessage || 'GATT service discovery failed.'} (${rawName || 'GATT error'}). Keep the phone close to the lock and retry. If this phone had an old Bluetooth bond with the lock, remove the old pairing in phone Bluetooth settings first.`;
      } else if (stage === 'writing') {
        title = 'Pairing code was not accepted';
        detail = rawMessage
          ? `The Bluetooth write failed: ${rawMessage} (${rawName || 'GATT error'}). Accept the phone pairing prompt, remove any old Bluetooth bond with the lock, and retry.`
          : 'The Bluetooth write failed. Accept the phone pairing prompt and retry.';
      } else if (rawName === 'NetworkError' || rawName === 'InvalidStateError') {
        detail = 'The Bluetooth link dropped before pairing finished. Keep the phone close to the lock and retry.';
      } else if (rawName === 'SecurityError') {
        detail = 'The browser blocked Bluetooth. Allow Bluetooth for this site and retry.';
      } else {
        detail = rawMessage || 'The Bluetooth connection failed.';
      }
      setOutcome({ tone: 'danger', title, detail });
      try {
        server?.disconnect();
      } catch {
        // Ignore disconnect errors after a failed connect.
      }
    } finally {
      if (chosenDevice && disconnectedHandler) {
        chosenDevice.removeEventListener?.('gattserverdisconnected', disconnectedHandler);
      }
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

                {steps.length > 0 && (
                  <div className="rounded-xl border border-white/10 bg-[#111a29] px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-navy-400">
                      Bluetooth steps
                    </p>
                    <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto font-mono text-[10px] leading-relaxed text-navy-300">
                      {steps.map((line, index) => (
                        <p key={index}>{line}</p>
                      ))}
                    </div>
                  </div>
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
