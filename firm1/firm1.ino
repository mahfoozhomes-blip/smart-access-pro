#include <esp_interface.h>
#include <esp_random.h>
// SMART GLASS DOOR LOCK - ESP32-S3 + SINRIC PRO + SUPABASE HEARTBEAT
// Local RFID / R307S fingerprint / OLED / joystick / buzzer / RGB / relay logic preserved.
// Supabase heartbeat + command receiver, including cloud-initiated RFID / fingerprint enrollment.
//
// BEFORE UPLOADING:
// 1) Fill wifiPassword, DEVICE_TOKEN, and SUPABASE_PUBLISHABLE_KEY privately.
// 2) Sinric settings are optional; fill them later to re-enable Sinric Pro.
// Do not paste these credentials into chat or publish this sketch publicly.

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <time.h>
#include <string.h>
#include <stdlib.h>
#include <utility>
#include <SinricPro.h>
#include <SinricProSwitch.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLESecurity.h>
#include <BLEUtils.h>
#include <BLEAdvertising.h>
#include <BLEScan.h>
#include <BLEAdvertisedDevice.h>
// Arduino-ESP32 3.3.x uses NimBLE on ESP32-S3. Bluedroid headers such as
// esp_gap_ble_api.h do not exist in that build. Include the NimBLE host API
// only when the NimBLE stack is active; BLEDevice.h already includes the
// Bluedroid headers when an older Bluedroid-based core is selected.
#if defined(CONFIG_NIMBLE_ENABLED)
#include <host/ble_hs.h>
#include <host/ble_sm.h>
#include <host/ble_store.h>
#endif
#include <mbedtls/aes.h>
#include <mbedtls/error.h>
#include <esp_heap_caps.h>

// =====================================================
// PRIVATE CREDENTIALS - FILL THESE VALUES ON YOUR PC
// =====================================================
const char wifiSSID[] = "Flow";
const char wifiPassword[] = "1111111111";

#define SINRIC_APP_KEY "b833b411-ac86-4423-9ea8-090fb69421b8"
#define SINRIC_APP_SECRET "80f39d11-147c-4dcb-ae3d-28a18c454418-35670eae-b553-442f-9112-c0f9b93746d6"
#define SINRIC_SWITCH_ID "6b03ed79814fdde8897171d6"

// Supabase controller identity (must match the dashboard record exactly).
#define DEVICE_ID "esp32-ff4fb2b9"
#define DEVICE_TOKEN "ce3f4b1d8951a865d43968ea47a0902d5442bd932fd88bb45c159d80b982eed4"
#define SUPABASE_PUBLISHABLE_KEY "sb_publishable_N2s_bMljio9MCDPs3I_X6w_pn3KkkHx"
#define SUPABASE_HOST "bdzkiufnstmtqpbiahiv.supabase.co"
#define SUPABASE_HEARTBEAT_URL "https://" SUPABASE_HOST "/functions/v1/device-heartbeat"
#define FIRMWARE_VERSION "0.7.3-nimble"
// SinricPro keeps a second TLS WebSocket session open. That session uses
// about 35-45 KB of heap and can block the Supabase HTTPS handshake. Set this
// to 1 only when Supabase TLS has enough free heap on your controller.
#define SINRIC_PRO_ENABLED 0

// TRUE = acknowledge without energizing the relay (bench delivery test only).
// FALSE = execute remote unlock and drive the relay for the requested duration.
#define REMOTE_UNLOCK_TEST_MODE false
// Largest release time the website can configure (500..20000 ms).
#define MAX_REMOTE_UNLOCK_MS 20000UL

#include <Wire.h>
#include <SPI.h>
#include <U8g2lib.h>
#include <MFRC522.h>
#include <Adafruit_Fingerprint.h>
#include <Adafruit_NeoPixel.h>
#include <Preferences.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>

// =====================================================
// EXISTING WIRING - UNCHANGED
// =====================================================
#define OLED_SDA 8
#define OLED_SCL 9
#define RFID_SS 10
#define RFID_MOSI 11
#define RFID_SCK 12
#define RFID_MISO 13
#define RFID_RST 14
#define BUZZER 15
#define FP_RX 16
#define FP_TX 17
#define JOY_X 4
#define JOY_Y 5
#define JOY_SW 6
#define RGB_PIN 48
#define RELAY_PIN 7
// Request-to-exit (REX) switch: dry contact from GPIO 3 to GND.
#define EXIT_SWITCH_PIN 3
#define EXIT_DEBOUNCE_MS 50UL

// Most common 5V one-channel relay modules are active LOW.
// If your module is active HIGH, change this to false.
#define RELAY_ACTIVE_LOW true

#define MAX_CARDS 10
// Fallback only. The website value arrives on every heartbeat and is kept in
// configuredUnlockDurationMs, which every unlock source uses.
#define UNLOCK_DURATION 3000UL
#define LONG_PRESS_MS 1200UL
#define MAX_FINGERPRINT_ID 127
#define ENROLL_TIMEOUT_MS 90000UL
#define ENROLL_KEEPALIVE_MS 2000UL
#define FP_FIRST_TIMEOUT_MS 30000UL
#define FP_REMOVE_TIMEOUT_MS 25000UL
#define FP_SECOND_TIMEOUT_MS 30000UL

// =====================================================
// BLE PROXIMITY AUTO-UNLOCK (configurable)
// =====================================================
// Filtered RSSI at or above this value triggers the unlock. About -75 to -80 dBm
// is roughly 3 to 4 metres. A stronger signal is a higher (less negative) number.
// The website can override these per controller on the Devices page.
#ifndef PROXIMITY_RSSI_THRESHOLD
#define PROXIMITY_RSSI_THRESHOLD -77
#endif
#ifndef PROXIMITY_COOLDOWN_MS
#define PROXIMITY_COOLDOWN_MS 30000UL
#endif
#define PROXIMITY_PAIR_WINDOW_MS 90000UL
#define PROXIMITY_PAIR_WINDOW_SECONDS (PROXIMITY_PAIR_WINDOW_MS / 1000UL)
// Let the browser read the OK reply before the firmware stops pairing and
// sends the acknowledgement heartbeat.
#define PROXIMITY_RESPONSE_GRACE_MS 500UL
#define PROXIMITY_SCAN_WINDOW_MS 600UL
#define PROXIMITY_SCAN_REST_MS 150UL
#define PROXIMITY_RSSI_SAMPLES 1
#define PROXIMITY_RSSI_CONFIRM 1
#define PROXIMITY_OUT_OF_RANGE_MS 3000UL
// Restart the scan periodically so NimBLE frees old rotating-address entries
// instead of keeping every unique advertiser in RAM forever.
#define PROXIMITY_SCAN_RESTART_MS 30000UL
// Trimmed capacity keeps heap free for the TLS handshake (about 40 KB needed).
// 64 peers and 64 RPA cache entries are enough for a large door installation.
#ifndef PROXIMITY_MAX_TRACKED
#define PROXIMITY_MAX_TRACKED 64
#endif
#define PROXIMITY_FORGET_MS 4000UL
#ifndef MAX_PROXIMITY_PEERS
#define MAX_PROXIMITY_PEERS 64
#endif
#define PROXIMITY_RESOLVE_CACHE_SIZE 64
#define PROXIMITY_RESOLVE_CACHE_MS 60000UL
// Short negative cache only. It stops repeated AES work for unknown phones
// without delaying a real match for long.
#define PROXIMITY_RESOLVE_NEGATIVE_MS 1000UL
#define PROXIMITY_NEGATIVE_CACHE_SIZE 32
#define PROXIMITY_ID_CHARS 12
#define PROXIMITY_ID_BUF (PROXIMITY_ID_CHARS + 1)
#define PROXIMITY_BOND_LIST_MAX 32
// A TLS handshake needs contiguous internal RAM, not just a large total heap.
// Skip the attempt and back off when either value is below this safety floor.
#define HEARTBEAT_MIN_FREE_HEAP 48000UL
// Wait briefly after pausing BLE scan for this contiguous block target.
#define HEARTBEAT_MIN_LARGEST_BLOCK 40000UL
// Compact TLS buffers fit above this hard floor if the target takes too long.
#define HEARTBEAT_HARD_MIN_LARGEST_BLOCK 36000UL
#define HEARTBEAT_HEAP_WAIT_MS 1200UL
#ifndef PROXIMITY_UNLOCK_QUEUE_SIZE
#define PROXIMITY_UNLOCK_QUEUE_SIZE 8
#endif
#define PROXIMITY_BOND_WAIT_MS 20000UL
#define PROXIMITY_PAIR_KEEPALIVE_MS 15000UL
// Keep the pairing link fast and stable during GATT discovery.
#define PROXIMITY_CONN_MIN_INTERVAL 12
#define PROXIMITY_CONN_MAX_INTERVAL 24
#define PROXIMITY_CONN_LATENCY 0
#define PROXIMITY_CONN_TIMEOUT 600
#define PROXIMITY_CONN_PARAM_DELAY_MS 250UL
#define PROXIMITY_PREFERRED_MTU 247
#define PROXIMITY_SERVICE_UUID "12345678-1234-1234-1234-1234567890AB"
#define PROXIMITY_CHARACTERISTIC_UUID "12345678-1234-1234-1234-1234567890AC"

#define EV_NONE 0
#define EV_UP 1
#define EV_DOWN 2
#define EV_LEFT 3
#define EV_RIGHT 4
#define EV_PRESS 5
#define EV_LONGPRESS 6

// =====================================================
// SUPABASE TLS ROOT CA
// Trusted CA bundle: self-signed GTS Root R4, the cross-signed GTS Root R4
// that Supabase sends in its TLS chain, and the GlobalSign Root CA that signs
// that cross certificate.
// =====================================================
static const char SUPABASE_ROOT_CA[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
MIICCjCCAZGgAwIBAgIQbkepyIuUtui7OyrYorLBmTAKBggqhkjOPQQDAzBHMQsw
CQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEU
MBIGA1UEAxMLR1RTIFJvb3QgUjQwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAw
MDAwWjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZp
Y2VzIExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjQwdjAQBgcqhkjOPQIBBgUrgQQA
IgNiAATzdHOnaItgrkO4NcWBMHtLSZ37wWHO5t5GvWvVYRg1rkDdc/eJkTBa6zzu
hXyiQHY7qca4R9gq55KRanPpsXI5nymfopjTX15YhmUPoYRlBtHci8nHc8iMai/l
xKvRHYqjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMBAf8EBTADAQH/MB0GA1Ud
DgQWBBSATNbrdP9JNqPV2Py1PsVq8JQdjDAKBggqhkjOPQQDAwNnADBkAjBqUFJ0
CMRw3J5QdCHojXohw0+WbhXRIjVhLfoIN+4Zba3bssx9BzT1YBkstTTZbyACMANx
sbqjYAuG7ZoIapVon+Kz4ZNkfF6Tpt95LY2F45TPI11xzPKwTdb+mciUqXWi4w==
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIDejCCAmKgAwIBAgIQf+UwvzMTQ77dghYQST2KGzANBgkqhkiG9w0BAQsFADBX
MQswCQYDVQQGEwJCRTEZMBcGA1UEChMQR2xvYmFsU2lnbiBudi1zYTEQMA4GA1UE
CxMHUm9vdCBDQTEbMBkGA1UEAxMSR2xvYmFsU2lnbiBSb290IENBMB4XDTIzMTEx
NTAzNDMyMVoXDTI4MDEyODAwMDA0MlowRzELMAkGA1UEBhMCVVMxIjAgBgNVBAoT
GUdvb2dsZSBUcnVzdCBTZXJ2aWNlcyBMTEMxFDASBgNVBAMTC0dUUyBSb290IFI0
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE83Rzp2iLYK5DuDXFgTB7S0md+8Fhzube
Rr1r1WEYNa5A3XP3iZEwWus87oV8okB2O6nGuEfYKueSkWpz6bFyOZ8pn6KY019e
WIZlD6GEZQbR3IvJx3PIjGov5cSr0R2Ko4H/MIH8MA4GA1UdDwEB/wQEAwIBhjAd
BgNVHSUEFjAUBggrBgEFBQcDAQYIKwYBBQUHAwIwDwYDVR0TAQH/BAUwAwEB/zAd
BgNVHQ4EFgQUgEzW63T/STaj1dj8tT7FavCUHYwwHwYDVR0jBBgwFoAUYHtmGkUN
l8qJUC99BM00qP/8/UswNgYIKwYBBQUHAQEEKjAoMCYGCCsGAQUFBzAChhpodHRw
Oi8vaS5wa2kuZ29vZy9nc3IxLmNydDAtBgNVHR8EJjAkMCKgIKAehhxodHRwOi8v
Yy5wa2kuZ29vZy9yL2dzcjEuY3JsMBMGA1UdIAQMMAowCAYGZ4EMAQIBMA0GCSqG
SIb3DQEBCwUAA4IBAQAYQrsPBtYDh5bjP2OBDwmkoWhIDDkic574y04tfzHpn+cJ
odI2D4SseesQ6bDrarZ7C30ddLibZatoKiws3UL9xnELz4ct92vID24FfVbiI1hY
+SW6FoVHkNeWIP0GCbaM4C6uVdF5dTUsMVs/ZbzNnIdCp5Gxmx5ejvEau8otR/Cs
kGN+hr/W5GvT1tMBjgWKZ1i4//emhA1JG1BbPzoLJQvyEotc03lXjTaCzv8mEbep
8RqZ7a2CPsgRbuvTPBwcOMBBmuFeU88+FSBX6+7iP0il8b4Z0QFqIwwMHfs/L6K1
vepuoxtGzi4CZ68zJpiq1UvSqTbFJjtbD4seiMHl
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIDdTCCAl2gAwIBAgILBAAAAAABFUtaw5QwDQYJKoZIhvcNAQEFBQAwVzELMAkG
A1UEBhMCQkUxGTAXBgNVBAoTEEdsb2JhbFNpZ24gbnYtc2ExEDAOBgNVBAsTB1Jv
b3QgQ0ExGzAZBgNVBAMTEkdsb2JhbFNpZ24gUm9vdCBDQTAeFw05ODA5MDExMjAw
MDBaFw0yODAxMjgxMjAwMDBaMFcxCzAJBgNVBAYTAkJFMRkwFwYDVQQKExBHbG9i
YWxTaWduIG52LXNhMRAwDgYDVQQLEwdSb290IENBMRswGQYDVQQDExJHbG9iYWxT
aWduIFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDaDuaZ
jc6j40+Kfvvxi4Mla+pIH/EqsLmVEQS98GPR4mdmzxzdzxtIK+6NiY6arymAZavp
xy0Sy6scTHAHoT0KMM0VjU/43dSMUBUc71DuxC73/OlS8pF94G3VNTCOXkNz8kHp
1Wrjsok6Vjk4bwY8iGlbKk3Fp1S4bInMm/k8yuX9ifUSPJJ4ltbcdG6TRGHRjcdG
snUOhugZitVtbNV4FpWi6cgKOOvyJBNPc1STE4U6G7weNLWLBYy5d4ux2x8gkasJ
U26Qzns3dLlwR5EiUWMWea6xrkEmCMgZK9FGqkjWZCrXgzT/LCrBbBlDSgeF59N8
9iFo7+ryUp9/k5DPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMBAf8E
BTADAQH/MB0GA1UdDgQWBBRge2YaRQ2XyolQL30EzTSo//z9SzANBgkqhkiG9w0B
AQUFAAOCAQEA1nPnfE920I2/7LqivjTFKDK1fPxsnCwrvQmeU79rXqoRSLblCKOz
yj1hTdNGCbM+w6DjY1Ub8rrvrTnhQ7k4o+YviiY776BQVvnGCv04zcQLcFGUl5gE
38NflNUVyRRBnMRddWQVDf9VMOyGj/8N7yy5Y0b2qvzfvGn9LhJIZJrglfCm7ymP
AbEVtQwdpf5pLGkkeB6zpxxxYu7KyJesF12KwvhHhm4qxFYxldBniYUr+WymXUad
DKqC5JlR3XC321Y9YeRq4VzW9v493kHMB65jUr9TU/Qr6cf9tveCX4XSQRjbgbME
HMUfpIBvFSDJ3gyICh3WZlXi/EjJKSZp4A==
-----END CERTIFICATE-----
)EOF";

U8G2_SSD1306_128X64_NONAME_F_HW_I2C oled(U8G2_R0, U8X8_PIN_NONE, OLED_SCL, OLED_SDA);
MFRC522 rfid(RFID_SS, RFID_RST);
HardwareSerial fingerSerial(1);
Adafruit_Fingerprint finger(&fingerSerial);
Adafruit_NeoPixel rgb(1, RGB_PIN, NEO_GRB + NEO_KHZ800);
Preferences prefs;
bool prefsReady = false;

WiFiClientSecure supabaseTlsClient;

// Heartbeat I/O runs on core 0. The main loop only builds the request and
// applies the response, so HTTPS never freezes the joystick, OLED or relay.
SemaphoreHandle_t heartbeatMutex = nullptr;
TaskHandle_t heartbeatTaskHandle = nullptr;
volatile bool heartbeatInFlight = false;
bool heartbeatResponseReady = false;
String heartbeatRequestPayload;
String heartbeatResponseBody;
int heartbeatResponseCode = 0;

// =====================================================
// APPLICATION STATE
// =====================================================
enum Page { HOME, MENU, LOGIN, ADMIN, ADD_RFID, REMOVE_FP, REMOVE_RFID, STATUS_PAGE, RELAY_CONTROL };
Page page = HOME;

const String ADMIN_PIN = "2580";
String pinCode = "0000";
int pinPosition = 0;
int menuPosition = 0;
int adminPosition = 0;
int removeFpPosition = 0;
int removeCardPosition = 0;
int fingerprintIDs[MAX_FINGERPRINT_ID];
int fingerprintIDCount = 0;

bool fpReady = false;
bool fpProcessed = false;
bool doorUnlocked = false;
bool relayOn = false;
bool remoteRelayOverride = false;
bool buttonHeld = false;
bool longPressSent = false;
bool taskCancelled = false;
unsigned long buttonStart = 0;
unsigned long lastMove = 0;
unsigned long unlockStarted = 0;
unsigned long lastWiFiAttempt = 0;
const unsigned long WIFI_RECONNECT_INTERVAL = 10000UL;
bool sinricStarted = false;

// Heartbeat I/O is handled off-loop; this controls how often it is scheduled.
// The Supabase heartbeat is also the remote-command channel, so this interval is
// the floor on tap-to-relay latency. The backend advertises 250 ms
// (commandPollIntervalMs) and runs its command query in parallel with the rest
// of the beat. An in-flight guard below keeps only one request at a time, so a
// slow TLS handshake simply delays the next poll instead of overlapping.
const unsigned long HEARTBEAT_INTERVAL = 250UL;
const unsigned long ACK_RETRY_INTERVAL = 250UL;
unsigned long lastSupabaseHeartbeat = 0;
unsigned long lastHeartbeatAttempt = 0;
bool heartbeatNow = false;
bool wasWiFiConnected = false;
bool ntpStarted = false;
// NTP and retry state for Supabase. TLS needs a valid clock and enough
// contiguous heap; failed requests back off instead of looping every 250 ms.
bool ntpClockReadyLogged = false;
unsigned long lastNtpAttemptAt = 0;
const unsigned long HEARTBEAT_BACKOFF_MIN_MS = 1000UL;
const unsigned long HEARTBEAT_BACKOFF_MAX_MS = 30000UL;
unsigned long heartbeatBackoffMs = 0;
unsigned long heartbeatNextAttemptAt = 0;
int heartbeatFailureCount = 0;
bool heartbeatOfflineReported = false;
unsigned long lastClockWaitLogAt = 0;
// The BLE scanner pauses during the TLS handshake so mbedTLS gets more
// contiguous heap and the scan loop never competes with the handshake.
volatile bool proximityScanPauseRequested = false;
volatile bool proximityScanPaused = false;
volatile bool proximityBondMergeRequested = false;
// Last heartbeat failure details, copied to the main loop for rate-limited logs.
int heartbeatLastTlsError = 0;
uint32_t heartbeatLastFreeHeap = 0;
uint32_t heartbeatLastLargestBlock = 0;
bool heartbeatLastHeapGuardSkipped = false;
bool heartbeatLastHeapBelowTarget = false;
unsigned long lastHeartbeatDiagLogAt = 0;
unsigned long lastProximityBondSyncAt = 0;

// Standby shows a tiny Wi-Fi marker in its top corner. The last drawn state is
// kept so the screen is redrawn only when the connection state changes.
bool standbyWifiShown = false;

// Website Party Mode. While true the relay is held released and the auto-relock
// countdown is suspended. The flag arrives on every heartbeat.
bool partyMode = false;

// Bluetooth proximity state shared by the BLE task and the main loop. Strings
// and flags that cross tasks are protected by proximityMutex.
SemaphoreHandle_t proximityMutex = nullptr;
String activeProximityIds = "";
// Disabled phones are kept out of local/offline unlocks even without a policy beat.
String disabledProximityIds = "";
// Freshly paired phones are usable locally at once. Keep each one active until
// the server policy includes it, disables it, or it is deleted. Stored as CSV
// in NVS so several newly paired phones survive a reboot or HTTPS outage.
String proximityLocalPendingIds = "";
int proximityRssiThreshold = PROXIMITY_RSSI_THRESHOLD;
unsigned long proximityCooldownMs = PROXIMITY_COOLDOWN_MS;
char proximityUnlockQueue[PROXIMITY_UNLOCK_QUEUE_SIZE][PROXIMITY_ID_BUF];
int proximityUnlockHead = 0;
int proximityUnlockTail = 0;
int proximityUnlockCount = 0;
BLEServer *proximityBleServer = nullptr;
BLEAdvertising *proximityAdvertising = nullptr;
volatile bool proximityBleReady = false;
volatile bool proximityPairingActive = false;
volatile bool proximityPairDetected = false;
String proximityPairAddress = "";
String proximityPairIrk = "";
unsigned long proximityPairDetectedAt = 0;
String proximityPeerAddress = "";
String proximityPairCode = "";
BLECharacteristic *proximityCharacteristic = nullptr;
// NimBLE: bonding is requested from the main loop after the browser writes the
// pairing code, not inside the NimBLE host/GATT callback.
volatile bool proximityPairBondRequested = false;
volatile uint16_t proximityPairConnHandle = 0;
volatile bool proximityPairLinkConnected = false;
volatile bool proximityPairSecurityDone = false;
String proximityPairReply = "WAITING";
unsigned long proximityPairLastSecurityLogAt = 0;
volatile bool proximityPairConnParamsRequested = false;
volatile unsigned long proximityPairConnectedAt = 0;

// Persisted phone identities. Each record maps one canonical paired identity to
// its long-term Identity Resolving Key (IRK), so every later rotating RPA of
// that phone resolves to the same peer. Stored in NVS next to the other
// doorlock keys; proxPeers from older firmware is migrated automatically.
struct ProximityPeerRecord {
  char id[PROXIMITY_ID_BUF];
  uint8_t irk[16];
  bool hasIrk;
};
ProximityPeerRecord proximityPeers[MAX_PROXIMITY_PEERS];
int proximityPeerCount = 0;
#if defined(CONFIG_NIMBLE_ENABLED)
struct NimbleBondEntry {
  ble_addr_t addr;
  uint8_t irk[16];
  bool hasIrk;
};
struct NimbleBondList {
  NimbleBondEntry entries[PROXIMITY_BOND_LIST_MAX];
  int count;
};
NimbleBondList nimbleBondsCache;
#endif

// Pending device acknowledgement. Kept in RAM; if power is lost before ACK,
// the server-side command expires safely and is never replayed to the relay.
enum RemoteEnrollPhase { RE_IDLE, RE_RFID, RE_FP_FIRST, RE_FP_REMOVE, RE_FP_SECOND, RE_PROXIMITY };

struct PendingRemoteAck {
  bool active = false;
  String commandId;
  String deliveryNonce;
  String commandType;
  bool success = false;
  String errorCode;
  String uid;
  int sensorTemplateId = 0;
  uint32_t relayMs = 0;
  uint64_t expiresAtMs = 0;
  String bleAddress;
  String irk;
};
PendingRemoteAck pendingRemoteAck;

struct RemoteEnrollJob {
  String commandId;
  String deliveryNonce;
  String commandType;
  String label;
  uint64_t expiresAtMs = 0;
  unsigned long startedAt = 0;
  unsigned long phaseAt = 0;
  unsigned long lastKeepaliveAt = 0;
  unsigned long lastSensorPoll = 0;
  unsigned long lastBondPollAt = 0;
  bool bondFound = false;
  String bondCanonical = "";
  String bondIrk = "";
  int templateId = 0;
};
RemoteEnrollPhase remoteEnrollPhase = RE_IDLE;
RemoteEnrollJob remoteEnroll;
unsigned long remoteEnrollCooldownUntil = 0;
bool remoteEnrollActive() { return remoteEnrollPhase != RE_IDLE; }

// Credential policy mirrors the website. Locally stored credentials remain
// usable offline unless the website has disabled that exact UID/template ID.
String deniedCards = "";
String deniedFingerprints = "";
// False until a credential policy has been received (or restored from NVS).
// Fingerprint access fails closed while false, so a missing or old server
// policy can never leave every template implicitly permitted.
bool accessPolicyApplied = false;
bool fpInventoryComplete = false;
int fpInventoryNextId = 1;
unsigned long fpInventoryLastAt = 0;

// Confirmation screens (enrollment/delete) auto-return to Home so the OLED and
// RGB LED never stay stuck after a website action.
unsigned long homeRestoreAt = 0;

// Local access decisions are batched into the next heartbeat. Edge writes them
// into accessEvents, which is what the website's Access Logs page reads.
struct LocalAccessEvent {
  String eventId;
  String credentialType;
  String reference;
  String occurredAt;
  bool granted = false;
};
const int MAX_LOCAL_ACCESS_EVENTS = 8;
LocalAccessEvent localAccessEvents[MAX_LOCAL_ACCESS_EVENTS];
int localAccessEventCount = 0;
int accessEventsInFlight = 0;
uint32_t localAccessEventSeq = 0;

String isoUtcNow() {
  time_t now = time(nullptr);
  if (now < 1700000000) return "";
  struct tm tmUtc;
  gmtime_r(&now, &tmUtc);
  char buffer[24];
  strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%SZ", &tmUtc);
  return String(buffer);
}

void queueLocalAccessEvent(const String &credentialType, const String &reference, bool allowed) {
  if (localAccessEventCount >= MAX_LOCAL_ACCESS_EVENTS) {
    for (int i = 1; i < localAccessEventCount; i++) localAccessEvents[i - 1] = localAccessEvents[i];
    localAccessEventCount--;
  }
  LocalAccessEvent &event = localAccessEvents[localAccessEventCount++];
  event.eventId = "evt_" + String(DEVICE_ID) + "_" + String(millis()) + "_" +
                  String(esp_random(), HEX);
  event.credentialType = credentialType;
  event.reference = reference;
  event.granted = allowed;
  event.occurredAt = isoUtcNow();
  localAccessEventSeq++;
  heartbeatNow = true;
}

String accessEventsJson() {
  String out = "[";
  out.reserve(64 + localAccessEventCount * 128);
  for (int i = 0; i < localAccessEventCount; i++) {
    if (i > 0) out += ",";
    LocalAccessEvent &event = localAccessEvents[i];
    out += "{\"eventId\":\"" + event.eventId +
           "\",\"credentialType\":\"" + event.credentialType +
           "\",\"credentialReference\":\"" + event.reference +
           "\",\"result\":\"" + String(event.granted ? "granted" : "denied") +
           "\",\"timestamp\":\"" + event.occurredAt + "\"}";
  }
  out += "]";
  return out;
}

// Defined later in the sketch; prototypes are required because the heartbeat
// handler above uses them.
void startRemoteEnrollment(const String &commandId, const String &nonce,
                           const String &commandType, const String &label,
                           uint64_t expiresAtMs, const String &pairingCode = "");
void serviceRemoteEnrollment();
void failRemoteEnrollment(const String &errorCode);
void cancelRemoteEnrollment();
void applyAccessPolicy(const String &responseBody);
String normalizeBleId(const String &value);
bool proximityIdActive(const char *id);
void startProximityPairingMode(const String &pairCode = "");
void stopProximityPairingMode();
void serviceProximityBonding();
void startProximityAdvertising(const char *reason);
void serviceProximityPairing();
bool proximityBleLinkActive();
String proximityDisplayName(const String &id);
void syncProximityPolicy(const String &activeCsv, const String &disabledCsv, const String &irkCsv);
void clearProximityResolveCache();
void logProximityPeerTable(const char *tag);
void logProximityBondStore(const char *tag);
int mergeProximityBondIrks(const char *tag);
void upsertProximityPeer(const String &id, const String &irk, bool persist);
void removeProximityPeer(const String &id, bool persist);
void clearProximityPeers(bool persist);
String executeCredentialDelete(const String &commandType, const String &uid, int templateId);
String cardsInventory();
String fingerprintsInventory();
String proximityInventory();
void addFingerprintInventory(int id);
void removeFingerprintInventory(int id);
String compactUid(const String &uid);
bool cardDenied(const String &uid);
void clearCardTombstone(const String &uid);
String nameKey(const String &kind, const String &ref);

// One shared release time for remote, RFID, fingerprint, exit and relay-page
// unlocks. Updated from the heartbeat's unlockDurationMs and stored in NVS.
unsigned long configuredUnlockDurationMs = UNLOCK_DURATION;
unsigned long activeUnlockDurationMs = UNLOCK_DURATION;
// Last whole second drawn by the unlocked countdown, so the screen is only
// redrawn when the number changes.
int lastUnlockSecondsShown = -1;
// The Access Granted banner holds the screen for this long before the countdown.
const unsigned long GRANT_BANNER_MS = 1000;
bool grantBannerActive = false;
unsigned long grantBannerStartedAt = 0;
// Milliseconds of the release already spent on the banner. The countdown uses it
// so the number starts at the full duration and still ends when the relay locks.
unsigned long countdownOffsetMs = 0;

// ---------------- RGB ----------------
void rgbColor(uint8_t r, uint8_t g, uint8_t b) { rgb.setPixelColor(0, rgb.Color(r, g, b)); rgb.show(); }
void rgbRed() { rgbColor(255, 0, 0); }
void rgbGreen() { rgbColor(0, 255, 0); }
void rgbBlue() { rgbColor(0, 0, 255); }
void rgbOff() { rgbColor(0, 0, 0); }
void rgbStartup() { rgbRed(); delay(250); rgbGreen(); delay(250); rgbBlue(); delay(250); rgbOff(); }

// ---------------- Relay ----------------
void showAccessWaiting();
void showRelayControl();
void draw4(const String &a, const String &b = "", const String &c = "", const String &d = "");
void granted(const String &name = "");
void reportSinricState(bool state);
void drawStandbyScreen();
void drawPartyScreen();
void applyPartyMode(bool on);
void drawUnlockedScreen(uint32_t remainingMs);
void drawDeniedScreen(bool inverted = false);
void drawGrantedScreen(const String &name);
void drawEnrollScreen(const char *title, const char *detail = nullptr, bool largeTitle = false, bool largeDetail = false);
String cardDisplayName(const String &uid);
String fingerDisplayName(int id);
void drawLockIcon(int x, int y, bool open);
void showGrantedScreen(const String &name);

// ON energizes the relay using the existing active-LOW wiring.
void setRelay(bool on) {
  relayOn = on;
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_LOW ? (on ? LOW : HIGH) : (on ? HIGH : LOW));
  Serial.println(on ? "RELAY: ON" : "RELAY: OFF");
}

// Sinric Switch ON = request a short local unlock pulse; OFF = lock immediately.
bool onSinricPowerState(const String &deviceId, bool &state) {
  Serial.printf("SINRIC: %s requested %s\n", deviceId.c_str(), state ? "UNLOCK" : "LOCK");
  if (state) {
    granted();
    state = true;
  } else {
    remoteRelayOverride = false;
    doorUnlocked = false;
    setRelay(false);
    if (page == HOME) showAccessWaiting();
    else if (page == RELAY_CONTROL) showRelayControl();
    reportSinricState(false);
    state = false;
  }
  return true;
}

void reportSinricState(bool state) {
  if (!sinricStarted || WiFi.status() != WL_CONNECTED) return;
  SinricProSwitch &doorSwitch = SinricPro[SINRIC_SWITCH_ID];
  doorSwitch.sendPowerStateEvent(state);
}

bool sinricCredentialsConfigured() {
  if (!SINRIC_PRO_ENABLED) return false;
  return String(SINRIC_APP_KEY) != "YOUR_SINRIC_APP_KEY" &&
         String(SINRIC_APP_SECRET) != "YOUR_SINRIC_APP_SECRET" &&
         String(SINRIC_SWITCH_ID) != "YOUR_SINRIC_SWITCH_ID";
}

void setupSinricPro() {
  SinricProSwitch &doorSwitch = SinricPro[SINRIC_SWITCH_ID];
  doorSwitch.onPowerState(onSinricPowerState);
  SinricPro.onConnected([]() { Serial.println("SINRIC: CONNECTED"); });
  SinricPro.onDisconnected([]() { Serial.println("SINRIC: DISCONNECTED"); });
  SinricPro.begin(SINRIC_APP_KEY, SINRIC_APP_SECRET);
  sinricStarted = true;
}

// ---------------- Supabase heartbeat ----------------
bool heartbeatCredentialsConfigured() {
  return strlen(DEVICE_TOKEN) >= 32 &&
         String(DEVICE_TOKEN) != "PASTE_PRIVATE_DEVICE_TOKEN_HERE" &&
         strlen(SUPABASE_PUBLISHABLE_KEY) > 20 &&
         String(SUPABASE_PUBLISHABLE_KEY) != "PASTE_SUPABASE_PUBLISHABLE_KEY_HERE";
}

bool supabaseClockReady() {
  unsigned long now = millis();
  if (!ntpStarted || lastNtpAttemptAt == 0 || now - lastNtpAttemptAt >= 30000UL) {
    configTime(0, 0, "pool.ntp.org", "time.google.com");
    ntpStarted = true;
    lastNtpAttemptAt = now;
  }
  // TLS certificate validation requires a real clock for certificate dates.
  return time(nullptr) > 1760000000;
}

// Minimal JSON field reader for the fixed, flat command object returned by
// device-heartbeat. All command identifiers and nonces are ASCII tokens.
String jsonStringField(const String &json, const char *field) {
  String marker = String("\"") + field + "\"";
  int keyAt = json.indexOf(marker);
  if (keyAt < 0) return "";
  int colonAt = json.indexOf(':', keyAt + marker.length());
  if (colonAt < 0) return "";
  int quoteAt = colonAt + 1;
  while (quoteAt < (int)json.length() &&
         (json[quoteAt] == ' ' || json[quoteAt] == '\t' || json[quoteAt] == '\r' || json[quoteAt] == '\n')) {
    quoteAt++;
  }
  // A null, number, boolean, array or object is not a string value. The old
  // reader jumped to the next quote and returned the next key name (for example
  // "uid": null returned "bleAddress"), so proximity deletes used the wrong UID.
  if (quoteAt >= (int)json.length() || json[quoteAt] != '"') return "";
  int endAt = quoteAt + 1;
  while (endAt < (int)json.length()) {
    if (json[endAt] == '\\') { endAt += 2; continue; }
    if (json[endAt] == '"') break;
    endAt++;
  }
  if (endAt >= (int)json.length()) return "";
  return json.substring(quoteAt + 1, endAt);
}

uint64_t jsonUint64Field(const String &json, const char *field) {
  String marker = String("\"") + field + "\"";
  int keyAt = json.indexOf(marker);
  if (keyAt < 0) return 0;
  int colonAt = json.indexOf(':', keyAt + marker.length());
  if (colonAt < 0) return 0;
  int startAt = colonAt + 1;
  while (startAt < (int)json.length() && (json[startAt] == ' ' || json[startAt] == '\t')) startAt++;
  int endAt = startAt;
  while (endAt < (int)json.length() && json[endAt] >= '0' && json[endAt] <= '9') endAt++;
  if (endAt == startAt) return 0;
  return strtoull(json.substring(startAt, endAt).c_str(), nullptr, 10);
}

long jsonIntField(const String &json, const char *field) {
  String marker = String("\"") + field + "\"";
  int keyAt = json.indexOf(marker);
  if (keyAt < 0) return 0;
  int colonAt = json.indexOf(':', keyAt + marker.length());
  if (colonAt < 0) return 0;
  int startAt = colonAt + 1;
  while (startAt < (int)json.length() && (json[startAt] == ' ' || json[startAt] == '\t')) startAt++;
  bool negative = false;
  if (startAt < (int)json.length() && json[startAt] == '-') { negative = true; startAt++; }
  int endAt = startAt;
  while (endAt < (int)json.length() && json[endAt] >= '0' && json[endAt] <= '9') endAt++;
  if (endAt == startAt) return 0;
  long value = strtol(json.substring(startAt, endAt).c_str(), nullptr, 10);
  return negative ? -value : value;
}

String jsonObjectField(const String &json, const char *field) {
  String marker = String("\"") + field + "\"";
  int keyAt = json.indexOf(marker);
  if (keyAt < 0) return "";
  int colonAt = json.indexOf(':', keyAt + marker.length());
  if (colonAt < 0) return "";
  int startAt = json.indexOf('{', colonAt + 1);
  int nullAt = json.indexOf("null", colonAt + 1);
  if (startAt < 0 || (nullAt >= 0 && nullAt < startAt)) return "";
  int depth = 0;
  for (int i = startAt; i < (int)json.length(); i++) {
    if (json[i] == '{') depth++;
    else if (json[i] == '}') {
      depth--;
      if (depth == 0) return json.substring(startAt, i + 1);
    }
  }
  return "";
}

void clearPendingRemoteAck() {
  pendingRemoteAck.active = false;
  pendingRemoteAck.commandId = "";
  pendingRemoteAck.deliveryNonce = "";
  pendingRemoteAck.commandType = "";
  pendingRemoteAck.errorCode = "";
  pendingRemoteAck.uid = "";
  pendingRemoteAck.sensorTemplateId = 0;
  pendingRemoteAck.success = false;
  pendingRemoteAck.relayMs = 0;
  pendingRemoteAck.expiresAtMs = 0;
  pendingRemoteAck.bleAddress = "";
  pendingRemoteAck.irk = "";
}

void queueRemoteAck(const String &commandId, const String &nonce,
                    bool success, const String &errorCode,
                    uint32_t relayMs, uint64_t expiresAtMs,
                    const String &commandType = "remote-unlock",
                    const String &uid = "", int sensorTemplateId = 0,
                    const String &bleAddress = "", const String &irk = "") {
  pendingRemoteAck.active = true;
  pendingRemoteAck.commandId = commandId;
  pendingRemoteAck.deliveryNonce = nonce;
  pendingRemoteAck.commandType = commandType;
  pendingRemoteAck.success = success;
  pendingRemoteAck.errorCode = errorCode;
  pendingRemoteAck.uid = uid;
  pendingRemoteAck.sensorTemplateId = sensorTemplateId;
  pendingRemoteAck.relayMs = relayMs;
  pendingRemoteAck.expiresAtMs = expiresAtMs;
  pendingRemoteAck.bleAddress = bleAddress;
  pendingRemoteAck.irk = irk;
  // Send the first ACK attempt on the next loop, not after the retry interval.
  // This matters when a short-lived unlock command was delivered near its TTL.
  heartbeatNow = true;
}

// Persist a rolling cache of the last 16 remote command IDs in NVS.
// All remote commands fail closed if NVS is unavailable or a cache write fails.
bool wasRemoteCommandProcessed(const String &commandId) {
  if (!prefsReady) return true;
  for (uint8_t i = 0; i < 16; i++) {
    String key = "rCmd" + String(i);
    if (prefs.getString(key.c_str(), "") == commandId) return true;
  }
  return false;
}

bool rememberRemoteCommand(const String &commandId) {
  if (!prefsReady || commandId.length() == 0) return false;
  uint32_t index = prefs.getUInt("rCmdIdx", 0) % 16;
  String key = "rCmd" + String(index);
  size_t commandBytes = prefs.putString(key.c_str(), commandId);
  if (commandBytes == 0) return false;
  size_t indexBytes = prefs.putUInt("rCmdIdx", (index + 1) % 16);
  return indexBytes > 0;
}
void executeRemoteUnlock(uint32_t durationMs, const String &name = "") {
  if (durationMs < 1 || durationMs > MAX_REMOTE_UNLOCK_MS) return;
  activeUnlockDurationMs = durationMs;
  remoteRelayOverride = false;
  doorUnlocked = true;
  unlockStarted = millis();
  setRelay(true);
  rgbGreen();
  countdownOffsetMs = 0;
  grantBannerActive = false;
  if (page == HOME) {
    // A name only exists if the backend sends one with the command.
    if (name.length() > 0 && durationMs > GRANT_BANNER_MS + 500) showGrantedScreen(name);
    else drawUnlockedScreen(durationMs);
  }
  else draw4("REMOTE ACCESS", "DOOR: UNLOCKED", "Timed release", "Auto lock active");
  Serial.printf("REMOTE UNLOCK: relay ON for %lu ms\n", (unsigned long)durationMs);
  successBeep();
  reportSinricState(true);
}

// Applies the command side of a heartbeat response: release time, Party Mode,
// cancellations, acknowledgements and the command itself. The credential policy
// is applied by processHeartbeatResponse() so the caller controls its order
// relative to a remote unlock.
void applyHeartbeatCommandResponse(const String &responseBody) {
  // The backend echoes the website's release time on every beat. Store it so a
  // card, fingerprint or exit unlock uses exactly the same duration as a remote
  // unlock, without waiting for a restart.
  uint64_t advertisedDuration = jsonUint64Field(responseBody, "unlockDurationMs");
  if (advertisedDuration >= 500 && advertisedDuration <= MAX_REMOTE_UNLOCK_MS) {
    unsigned long nextDuration = (unsigned long)advertisedDuration;
    if (nextDuration != configuredUnlockDurationMs) {
      configuredUnlockDurationMs = nextDuration;
      if (prefsReady) prefs.putUInt("unlockMs", nextDuration);
      Serial.printf("CONFIG: unlock duration set to %lu ms\n", nextDuration);
    }
  }

  // Party Mode rides on every beat. Applying it here keeps the relay, the RGB
  // ring and the OLED in the state the website shows, without a new command
  // type or extra network round trip.
  applyPartyMode(responseBody.indexOf("\"partyMode\":true") >= 0);

  // Proximity settings ride on every beat too, so a change on the Devices page
  // reaches the scanner without a restart.
  long nextRssi = jsonIntField(responseBody, "proximityRssiThreshold");
  if (nextRssi <= -30 && nextRssi >= -90) {
    int value = (int)nextRssi;
    if (value != proximityRssiThreshold) {
      proximityRssiThreshold = value;
      if (prefsReady) prefs.putInt("proxRssi", value);
      Serial.printf("PROXIMITY: RSSI threshold set to %d dBm\n", value);
    }
  }
  uint64_t nextCooldown = jsonUint64Field(responseBody, "proximityCooldownMs");
  if (nextCooldown >= 5000 && nextCooldown <= 300000) {
    unsigned long value = (unsigned long)nextCooldown;
    if (value != proximityCooldownMs) {
      proximityCooldownMs = value;
      if (prefsReady) prefs.putUInt("proxCool", value);
      Serial.printf("PROXIMITY: cooldown set to %lu ms\n", value);
    }
  }

  // The website can cancel an enrollment it started. The next keepalive beat
  // then answers with this flag, and the controller leaves enrollment mode at
  // once instead of waiting for the 90 second fallback timeout.
  if (remoteEnrollActive() && responseBody.indexOf("\"enrollmentCancel\":true") >= 0) {
    cancelRemoteEnrollment();
    return;
  }

  if (pendingRemoteAck.active &&
      responseBody.indexOf("\"acknowledgementAccepted\":true") >= 0) {
    Serial.println("SUPABASE: Command acknowledgement accepted.");
    clearPendingRemoteAck();
  } else if (pendingRemoteAck.active && pendingRemoteAck.expiresAtMs > 0 &&
             (uint64_t)time(nullptr) * 1000ULL >= pendingRemoteAck.expiresAtMs) {
    Serial.println("SUPABASE: Command expired before acknowledgement was accepted.");
    clearPendingRemoteAck();
  }

  // Never accept a second command while an acknowledgement or an enrollment is
  // still in progress. The server delivers at most one command per heartbeat.
  if (pendingRemoteAck.active) return;
  if (remoteEnrollActive()) return;

  String commandJson = jsonObjectField(responseBody, "command");
  if (commandJson.length() == 0) return;

  String commandId = jsonStringField(commandJson, "commandId");
  String commandType = jsonStringField(commandJson, "commandType");
  String commandDeviceId = jsonStringField(commandJson, "deviceId");
  String nonce = jsonStringField(commandJson, "deliveryNonce");
  String label = jsonStringField(commandJson, "label");
  String pairingCode = jsonStringField(commandJson, "pairingCode");
  uint64_t expiresAtMs = jsonUint64Field(commandJson, "expiresAtMs");
  uint64_t nowMs = (uint64_t)time(nullptr) * 1000ULL;
  uint64_t durationValue = jsonUint64Field(commandJson, "unlockDurationMs");

  bool isRemoteUnlock = (commandType == "remote-unlock");
  bool isRfidEnroll = (commandType == "enroll-rfid");
  bool isFingerprintEnroll = (commandType == "enroll-fingerprint");
  bool isProximityEnroll = (commandType == "enroll-proximity");
  bool isRfidDelete = (commandType == "delete-rfid");
  bool isFingerprintDelete = (commandType == "delete-fingerprint");
  bool isProximityDelete = (commandType == "delete-proximity");
  bool isRfidClear = (commandType == "clear-rfid");
  bool isFingerprintClear = (commandType == "clear-fingerprint");
  bool isProximityClear = (commandType == "clear-proximity");
  bool isCredentialDelete = isRfidDelete || isFingerprintDelete ||
                            isProximityDelete || isRfidClear ||
                            isFingerprintClear || isProximityClear;

  if (!isRemoteUnlock && !isRfidEnroll && !isFingerprintEnroll &&
      !isProximityEnroll && !isCredentialDelete) {
    Serial.println("REMOTE: ignored unsupported command type.");
    return;
  }

  if (commandId.length() < 8 || commandId.length() > 80 ||
      commandDeviceId != String(DEVICE_ID) ||
      nonce.length() < 20 || nonce.length() > 80) {
    Serial.println("REMOTE: rejected malformed command envelope.");
    return;
  }

  if (expiresAtMs == 0 || nowMs == 0 || expiresAtMs <= nowMs) {
    Serial.println("REMOTE: command expired; no action.");
    queueRemoteAck(commandId, nonce, false, "command-expired", 0, expiresAtMs, commandType);
    return;
  }

  if (doorUnlocked || relayOn) {
    Serial.println("REMOTE: relay already active; command rejected.");
    queueRemoteAck(commandId, nonce, false, "relay-already-active", 0, expiresAtMs, commandType);
    return;
  }

  // Fail closed if persistent replay protection is not available.
  if (!prefsReady) {
    Serial.println("REMOTE: NVS unavailable; command rejected.");
    queueRemoteAck(commandId, nonce, false, "replay-storage-unavailable", 0, expiresAtMs, commandType);
    return;
  }

  // Reject commands already processed, including after a controller reboot.
  if (wasRemoteCommandProcessed(commandId)) {
    Serial.println("REMOTE: duplicate/replayed command rejected.");
    queueRemoteAck(commandId, nonce, false, "duplicate-command", 0, expiresAtMs, commandType);
    return;
  }
  if (!rememberRemoteCommand(commandId)) {
    Serial.println("REMOTE: replay cache write failed; command rejected.");
    queueRemoteAck(commandId, nonce, false, "replay-cache-write-failed", 0, expiresAtMs, commandType);
    return;
  }

  if (isRemoteUnlock) {
    // The website range is 500..20000 ms. A missing field falls back to the
    // duration this controller already learned from the heartbeat, and a value
    // outside the range is clamped, so a valid unlock is never refused only
    // because of the release time.
    uint32_t requestedDuration = durationValue == 0
      ? (uint32_t)configuredUnlockDurationMs
      : (uint32_t)durationValue;
    if (requestedDuration < 500) requestedDuration = 500;
    if (requestedDuration > MAX_REMOTE_UNLOCK_MS) requestedDuration = MAX_REMOTE_UNLOCK_MS;
    if (durationValue < 1 || durationValue > MAX_REMOTE_UNLOCK_MS) {
      Serial.printf("REMOTE UNLOCK: duration %lu ms adjusted to %lu ms\n",
                    (unsigned long)durationValue, (unsigned long)requestedDuration);
    }
    if (REMOTE_UNLOCK_TEST_MODE) {
      Serial.println("REMOTE UNLOCK TEST MODE: command received; relay NOT activated.");
      queueRemoteAck(commandId, nonce, false, "test-mode-no-actuation", 0, expiresAtMs, commandType);
      return;
    }

    executeRemoteUnlock(requestedDuration, jsonStringField(commandJson, "requestedByName"));
    queueRemoteAck(commandId, nonce, true, "", requestedDuration, expiresAtMs, commandType);
    return;
  }

  // Website-initiated credential removal. These commands delete stored
  // credentials only and never touch the relay.
  if (isCredentialDelete) {
    String credentialUid = jsonStringField(commandJson, "uid");
    if ((isProximityDelete || isProximityClear) && credentialUid.length() == 0) {
      credentialUid = jsonStringField(commandJson, "bleAddress");
    }
    int templateId = (int)jsonUint64Field(commandJson, "sensorTemplateId");
    String failure = executeCredentialDelete(commandType, credentialUid, templateId);
    if (failure.length() == 0) {
      queueRemoteAck(commandId, nonce, true, "", 0, expiresAtMs, commandType);
    } else {
      queueRemoteAck(commandId, nonce, false, failure, 0, expiresAtMs, commandType);
    }
    return;
  }

  // RFID / fingerprint / Bluetooth proximity enrollment. The relay is never
  // touched here.
  if (isRfidEnroll) {
    startRemoteEnrollment(commandId, nonce, "enroll-rfid", label, expiresAtMs);
  } else if (isProximityEnroll) {
    startRemoteEnrollment(commandId, nonce, "enroll-proximity", label, expiresAtMs, pairingCode);
  } else {
    startRemoteEnrollment(commandId, nonce, "enroll-fingerprint", label, expiresAtMs);
  }
}

void processHeartbeatResponse(const String &responseBody) {
  // A remote unlock reaches the relay first. The credential policy sync does
  // NVS reads and allow-list writes on every beat, and it is not needed to
  // release the door, so it used to sit between the command and the relay for
  // no reason. Every other command keeps the original order: a credential
  // delete must be followed by the policy sync, never preceded by it, or the
  // stale allow-list would re-add the card the delete just removed.
  if (responseBody.indexOf("\"commandType\":\"remote-unlock\"") < 0) {
    applyAccessPolicy(responseBody);
    applyHeartbeatCommandResponse(responseBody);
  } else {
    applyHeartbeatCommandResponse(responseBody);
    applyAccessPolicy(responseBody);
  }
}

void buildHeartbeatPayload(String &payload) {
  // Reuse one buffer across beats instead of allocating a new String each time.
  payload = "";
  payload.reserve(2048);
  payload += "{\"deviceId\":\"" + String(DEVICE_ID) +
                   "\",\"firmwareVersion\":\"" + String(FIRMWARE_VERSION) +
                   "\",\"lockState\":\"" + String((doorUnlocked || partyMode) ? "unlocked" : "locked") +
                   "\",\"ipAddress\":\"" + WiFi.localIP().toString() + "\"";

  if (pendingRemoteAck.active) {
    payload += ",\"ackOnly\":true,\"acknowledgement\":{\"commandId\":\"" +
               pendingRemoteAck.commandId + "\",\"deliveryNonce\":\"" +
               pendingRemoteAck.deliveryNonce + "\",\"commandType\":\"" +
               pendingRemoteAck.commandType + "\",\"result\":\"" +
               String(pendingRemoteAck.success ? "success" : "failed") + "\"";
    if (pendingRemoteAck.errorCode.length() > 0) {
      payload += ",\"errorCode\":\"" + pendingRemoteAck.errorCode + "\"";
    }
    if (pendingRemoteAck.success && pendingRemoteAck.uid.length() > 0) {
      payload += ",\"uid\":\"" + pendingRemoteAck.uid + "\"";
    }
    if (pendingRemoteAck.success && pendingRemoteAck.sensorTemplateId > 0) {
      payload += ",\"sensorTemplateId\":" + String(pendingRemoteAck.sensorTemplateId);
    }
    if (pendingRemoteAck.success && pendingRemoteAck.bleAddress.length() > 0) {
      payload += ",\"bleAddress\":\"" + pendingRemoteAck.bleAddress + "\"";
    }
    if (pendingRemoteAck.success && pendingRemoteAck.irk.length() > 0) {
      payload += ",\"irk\":\"" + pendingRemoteAck.irk + "\"";
    }
    payload += ",\"relayMs\":" + String(pendingRemoteAck.relayMs) + "}";
  } else if (remoteEnrollActive()) {
    // Keep the controller online without accepting another command while a
    // technician is scanning a card or finger. The running command is named so
    // the server can tell this controller when the website cancels it.
    payload += ",\"ackOnly\":true,\"enrolling\":{\"commandId\":\"" +
               remoteEnroll.commandId + "\",\"deliveryNonce\":\"" +
               remoteEnroll.deliveryNonce + "\"}";
  }

  // Published so the dashboard can import credentials enrolled locally while
  // the controller was offline. Fingerprint templates never leave the sensor.
  payload += ",\"inventory\":{\"cards\":\"" + cardsInventory() +
             "\",\"fingerprints\":\"" + fingerprintsInventory() +
             "\",\"proximity\":\"" + proximityInventory() + "\"}";
  payload += ",\"accessEvents\":" + accessEventsJson();
  accessEventsInFlight = localAccessEventCount;
  payload += "}";
}

void pauseProximityScanForTls() {
  if (!proximityBleReady) return;
  proximityScanPauseRequested = true;
  unsigned long started = millis();
  while (!proximityScanPaused && proximityBleReady && millis() - started < 800UL) {
    vTaskDelay(pdMS_TO_TICKS(10));
  }
  // Let NimBLE release scan results and radio buffers before TLS allocates.
  vTaskDelay(pdMS_TO_TICKS(60));
}

void releaseProximityScanPause() {
  proximityScanPauseRequested = false;
}

int performHeartbeatRequest(const String &payload, String &responseBody) {
  responseBody = "";
  heartbeatLastHeapGuardSkipped = false;
  heartbeatLastHeapBelowTarget = false;
  bool pausedForTls = false;
  bool skippedForHeap = false;
  int finalCode = -1;
  int finalTlsError = 0;
  uint32_t finalFreeHeap = 0;
  uint32_t finalLargestBlock = 0;

  for (int attempt = 0; attempt < 2; attempt++) {
    bool needHandshake = !supabaseTlsClient.connected();
    if (needHandshake) {
      if (!pausedForTls) {
        pauseProximityScanForTls();
        pausedForTls = true;
      }
      // With the scan paused, wait briefly for freed scan/chatter buffers to
      // coalesce into one contiguous block. Stop early once the target is met.
      unsigned long waitStart = millis();
      for (;;) {
        finalFreeHeap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        finalLargestBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (finalFreeHeap >= HEARTBEAT_MIN_FREE_HEAP &&
            finalLargestBlock >= HEARTBEAT_MIN_LARGEST_BLOCK) break;
        if (millis() - waitStart >= HEARTBEAT_HEAP_WAIT_MS) break;
        vTaskDelay(pdMS_TO_TICKS(25));
      }
      if (finalFreeHeap < HEARTBEAT_MIN_FREE_HEAP ||
          finalLargestBlock < HEARTBEAT_HARD_MIN_LARGEST_BLOCK) {
        // -32512 (MBEDTLS_ERR_SSL_ALLOC_FAILED) is avoided by not starting TLS
        // until both total free heap and the largest contiguous block are safe.
        skippedForHeap = true;
        supabaseTlsClient.stop();
        break;
      }
      if (finalFreeHeap < HEARTBEAT_MIN_FREE_HEAP ||
          finalLargestBlock < HEARTBEAT_MIN_LARGEST_BLOCK) {
        static unsigned long lastBelowTargetLogAt = 0;
        unsigned long now = millis();
        if (lastBelowTargetLogAt == 0 || now - lastBelowTargetLogAt >= 5000UL) {
          lastBelowTargetLogAt = now;
          Serial.printf("SUPABASE: TLS heap below target (heap=%lu largest=%lu target=%lu); trying with floor %lu.\n",
                        (unsigned long)finalFreeHeap, (unsigned long)finalLargestBlock,
                        (unsigned long)HEARTBEAT_MIN_LARGEST_BLOCK,
                        (unsigned long)HEARTBEAT_HARD_MIN_LARGEST_BLOCK);
        }
      }
      if (attempt > 0) vTaskDelay(pdMS_TO_TICKS(200));
    }

    HTTPClient http;
    // A dead reused session must not stall the poll: the next unlock would
    // wait behind it. The read timeout stays long because the edge function
    // does its own database work before it answers.
    http.setConnectTimeout(4000);
    http.setTimeout(6000);
    // Keep the TLS session open between beats so the 250 ms poll does not pay
    // for a new handshake every time.
    http.setReuse(true);

    if (!http.begin(supabaseTlsClient, SUPABASE_HEARTBEAT_URL)) {
      finalCode = -1;
      supabaseTlsClient.stop();
      if (attempt == 0) {
        vTaskDelay(pdMS_TO_TICKS(150));
        continue;
      }
      break;
    }

    http.addHeader("Content-Type", "application/json");
    http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
    http.addHeader("x-device-token", DEVICE_TOKEN);

    int httpCode = http.POST(payload);
    int tlsError = 0;
    if (httpCode > 0) {
      responseBody = http.getString();
    } else {
      char tlsText[96] = {0};
      tlsError = supabaseTlsClient.lastError(tlsText, sizeof(tlsText));
      Serial.printf("SUPABASE: HTTPS attempt %d failed code=%d tls_error=%d (%s) reused=%d\n",
                    attempt + 1, httpCode, tlsError, tlsText,
                    needHandshake ? 0 : 1);
    }
    http.end();
    // A reused session the server already closed fails fast. Drop it so the
    // retry opens a clean TLS session instead of repeating the same error.
    if (httpCode <= 0) supabaseTlsClient.stop();
    finalCode = httpCode;
    finalTlsError = tlsError;
    finalFreeHeap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    finalLargestBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (httpCode > 0) break;
    if (attempt == 0) {
      vTaskDelay(pdMS_TO_TICKS(150));
      continue;
    }
  }

  heartbeatLastTlsError = finalTlsError;
  heartbeatLastFreeHeap = finalFreeHeap;
  heartbeatLastLargestBlock = finalLargestBlock;
  heartbeatLastHeapGuardSkipped = skippedForHeap;
  if (pausedForTls) releaseProximityScanPause();
  return finalCode;
}

String supabaseHostIpText() {
  static IPAddress cached;
  static unsigned long cachedAt = 0;
  static bool cachedOk = false;
  if (!cachedOk || millis() - cachedAt >= 30000UL) {
    cachedOk = WiFi.hostByName(SUPABASE_HOST, cached);
    cachedAt = millis();
  }
  return cachedOk ? cached.toString() : String("dns-failed");
}

void heartbeatNetworkTask(void *parameter) {
  (void)parameter;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);

    // The main loop does not change heartbeatRequestPayload while
    // heartbeatInFlight is true, so use it directly without a second copy.
    String response;
    int code = performHeartbeatRequest(heartbeatRequestPayload, response);

    xSemaphoreTake(heartbeatMutex, portMAX_DELAY);
    heartbeatResponseBody = std::move(response);
    heartbeatResponseCode = code;
    heartbeatResponseReady = true;
    heartbeatInFlight = false;
    xSemaphoreGive(heartbeatMutex);
  }
}

void serviceHeartbeatNetwork() {
  String response;
  int code = 0;
  bool ready = false;

  xSemaphoreTake(heartbeatMutex, portMAX_DELAY);
  if (heartbeatResponseReady) {
    // Move the response out and free its buffer before the next TLS attempt.
    response = std::move(heartbeatResponseBody);
    heartbeatResponseBody = String();
    code = heartbeatResponseCode;
    heartbeatResponseReady = false;
    ready = true;
  }
  xSemaphoreGive(heartbeatMutex);

  if (!ready) return;
  Serial.printf("SUPABASE HEARTBEAT HTTP: %d\n", code);
  if (code > 0) {
    // Any valid HTTP response clears the network backoff, including a 4xx/5xx.
    heartbeatBackoffMs = 0;
    heartbeatFailureCount = 0;
    heartbeatNextAttemptAt = 0;
    heartbeatOfflineReported = false;
    Serial.printf("SUPABASE: HTTP %d heap=%lu largest=%lu\n",
                  code, (unsigned long)heartbeatLastFreeHeap,
                  (unsigned long)heartbeatLastLargestBlock);
    Serial.println(response);
    if (code == 200) {
      Serial.println("SUPABASE: Heartbeat accepted.");
      // Events in this payload were accepted by the server; drop them now so
      // the next heartbeat does not resend the whole log.
      if (accessEventsInFlight > 0) {
        int sent = accessEventsInFlight < localAccessEventCount
          ? accessEventsInFlight : localAccessEventCount;
        for (int i = sent; i < localAccessEventCount; i++) {
          localAccessEvents[i - sent] = localAccessEvents[i];
        }
        localAccessEventCount -= sent;
        accessEventsInFlight = 0;
      }
      processHeartbeatResponse(response);
    }
  } else {
    heartbeatFailureCount++;
    if (heartbeatBackoffMs < HEARTBEAT_BACKOFF_MIN_MS) {
      heartbeatBackoffMs = HEARTBEAT_BACKOFF_MIN_MS;
    } else if (heartbeatBackoffMs < HEARTBEAT_BACKOFF_MAX_MS) {
      heartbeatBackoffMs *= 2UL;
      if (heartbeatBackoffMs > HEARTBEAT_BACKOFF_MAX_MS) {
        heartbeatBackoffMs = HEARTBEAT_BACKOFF_MAX_MS;
      }
    }
    unsigned long now = millis();
    heartbeatNextAttemptAt = now + heartbeatBackoffMs;
    if (lastHeartbeatDiagLogAt == 0 || now - lastHeartbeatDiagLogAt >= 1000UL) {
      lastHeartbeatDiagLogAt = now;
      char tlsText[96] = "none";
      if (heartbeatLastTlsError != 0) {
        mbedtls_strerror(heartbeatLastTlsError, tlsText, sizeof(tlsText));
      }
      String targetIp = supabaseHostIpText();
      if (heartbeatLastHeapGuardSkipped) {
        Serial.printf("SUPABASE: TLS deferred (low heap) heap=%lu largest=%lu need=%lu/%lu ip=%s target=%s epoch=%ld retry=%lu ms failures=%d\n",
                      (unsigned long)heartbeatLastFreeHeap,
                      (unsigned long)heartbeatLastLargestBlock,
                      (unsigned long)HEARTBEAT_MIN_FREE_HEAP,
                      (unsigned long)HEARTBEAT_MIN_LARGEST_BLOCK,
                      WiFi.localIP().toString().c_str(), targetIp.c_str(),
                      (long)time(nullptr),
                      heartbeatBackoffMs, heartbeatFailureCount);
      } else {
        Serial.printf("SUPABASE: HTTPS failed code=%d tls_error=%d (%s) heap=%lu largest=%lu ip=%s target=%s epoch=%ld retry=%lu ms failures=%d\n",
                      code, heartbeatLastTlsError, tlsText,
                      (unsigned long)heartbeatLastFreeHeap,
                      (unsigned long)heartbeatLastLargestBlock,
                      WiFi.localIP().toString().c_str(), targetIp.c_str(),
                      (long)time(nullptr),
                      heartbeatBackoffMs, heartbeatFailureCount);
      }
    }
    Serial.println("SUPABASE: HTTPS request failed; local access continues.");
  }
}

void sendSupabaseHeartbeat() {
  if (WiFi.status() != WL_CONNECTED || heartbeatTaskHandle == nullptr) return;
  if (heartbeatInFlight || heartbeatResponseReady) return;
  // Do not start a TLS handshake while a pairing phone is connected; the
  // radio and heap are needed for the GATT link and bonding.
  if (proximityPairingActive && proximityBleLinkActive() && !pendingRemoteAck.active) return;
  if ((long)(millis() - heartbeatNextAttemptAt) < 0) return;

  if (!heartbeatCredentialsConfigured()) {
    Serial.println("SUPABASE: Fill DEVICE_TOKEN and SUPABASE_PUBLISHABLE_KEY at top of sketch.");
    return;
  }

  if (!supabaseClockReady()) {
    unsigned long now = millis();
    if (lastClockWaitLogAt == 0 || now - lastClockWaitLogAt >= 5000UL) {
      lastClockWaitLogAt = now;
      Serial.printf("SUPABASE: Waiting for NTP clock before HTTPS heartbeat (heap=%lu largest=%lu).\n",
                    (unsigned long)ESP.getFreeHeap(),
                    (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    }
    return;
  }
  if (!ntpClockReadyLogged) {
    ntpClockReadyLogged = true;
    Serial.println("SUPABASE: NTP clock ready.");
  }

  xSemaphoreTake(heartbeatMutex, portMAX_DELAY);
  buildHeartbeatPayload(heartbeatRequestPayload);
  heartbeatInFlight = true;
  xSemaphoreGive(heartbeatMutex);
  xTaskNotifyGive(heartbeatTaskHandle);
}

// ---------------- Buzzer ----------------
void beep(int frequency, int duration) { tone(BUZZER, frequency); delay(duration); noTone(BUZZER); }
void successBeep() { beep(1800, 90); delay(80); beep(2300, 130); }
void deniedBeep() { beep(700, 160); delay(80); beep(700, 160); delay(80); beep(700, 160); }
void clickBeep() { beep(1500, 35); }

// ---------------- Display ----------------
void draw4(const String &a, const String &b, const String &c, const String &d) {
  oled.clearBuffer(); oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(0, 12, a.c_str()); oled.drawStr(0, 27, b.c_str());
  oled.drawStr(0, 42, c.c_str()); oled.drawStr(0, 57, d.c_str()); oled.sendBuffer();
}

// Centred text helper for the two status screens. The left margin is kept at
// 2 px so a wide glyph cannot be cut off at the panel edge.
void drawCenteredText(const char *text, int y, const uint8_t *font) {
  oled.setFont(font);
  int w = (int)oled.getStrWidth(text);
  int x = (128 - w) / 2;
  if (x < 2) x = 2;
  oled.drawStr(x, y, text);
}

// Uses the largest font whose text fits inside the panel, and centres it without
// a negative left margin. A long label therefore falls back a font size instead
// of losing its last glyph at the right edge of the panel.
void drawCenteredFit(const char *text, int y, const uint8_t *boldFont, const uint8_t *smallFont) {
  const int maxWidth = 126;
  const uint8_t *font = boldFont;
  oled.setFont(font);
  int width = (int)oled.getStrWidth(text);
  if (width > maxWidth) {
    font = smallFont;
    oled.setFont(font);
    width = (int)oled.getStrWidth(text);
  }
  // Even the small font can be too wide for a long label. The plain text font
  // keeps the whole string complete rather than clipped.
  if (width > maxWidth) {
    font = u8g2_font_6x12_tf;
    oled.setFont(font);
    width = (int)oled.getStrWidth(text);
  }
  int x = (128 - width) / 2;
  if (x < 0) x = 0;
  oled.drawStr(x, y, text);
}

// Padlock icon drawn from lines and a frame. 18 x 18 px, inside the panel.
void drawLockIcon(int x, int y, bool open) {
  if (open) {
    // Shackle lifts on the right side, so the lock reads as open.
    oled.drawHLine(x + 4, y, 9);
    oled.drawVLine(x + 4, y, 6);
  } else {
    // Closed shackle: two legs and a top bar.
    oled.drawHLine(x + 4, y, 10);
    oled.drawVLine(x + 4, y, 6);
    oled.drawVLine(x + 13, y, 6);
  }
  oled.drawFrame(x, y + 7, 18, 11);
  oled.drawDisc(x + 9, y + 12, 1);
  oled.drawVLine(x + 9, y + 13, 2);
}

// Tiny connection marker for the standby screen's top-right corner. Three
// rising bars mean online; a slash across them means offline. The whole mark
// stays in a 14 x 11 px corner, clear of the padlock and the panel edges.
void drawWifiStatusIcon(bool connected) {
  oled.drawBox(115, 6, 2, 3);
  oled.drawBox(119, 4, 2, 5);
  oled.drawBox(123, 2, 2, 7);
  if (!connected) oled.drawLine(113, 10, 126, 1);
}

// Standby padlock: a medium 20 x 22 px lock, larger than the small lock icon
// used on other screens, and still well clear of the text below it.
void drawStandbyLockIcon(int x, int y) {
  oled.drawHLine(x + 3, y, 14);
  oled.drawVLine(x + 3, y, 7);
  oled.drawVLine(x + 16, y, 7);
  oled.drawFrame(x, y + 7, 20, 15);
  oled.drawDisc(x + 10, y + 13, 1);
  oled.drawVLine(x + 10, y + 14, 3);
}

// Standby: medium padlock, bold LOCKED status, short scan hint.
void drawStandbyScreen() {
  bool wifiUp = (WiFi.status() == WL_CONNECTED);
  oled.clearBuffer();
  drawWifiStatusIcon(wifiUp);
  standbyWifiShown = wifiUp;
  drawStandbyLockIcon(54, 0);
  // A larger bold font for the status word, with the smaller bold font as a
  // fallback, so the label stays readable and never clips at the edges.
  drawCenteredFit("LOCKED", 46, u8g2_font_helvB24_tr, u8g2_font_helvB18_tr);
  drawCenteredText("RFID / Fingerprint", 56, u8g2_font_6x12_tf);
  drawCenteredText("scan to unlock", 63, u8g2_font_5x8_tf);
  oled.sendBuffer();
}

// Party Mode: the relay is held released, so the OLED says so plainly. The
// normal Wi-Fi marker and lock hints are replaced while the mode is active.
void drawPartyScreen() {
  oled.clearBuffer();
  drawCenteredFit("PARTY MODE", 20, u8g2_font_helvB18_tr, u8g2_font_helvB14_tr);
  drawCenteredFit("ACTIVE", 44, u8g2_font_helvB24_tr, u8g2_font_helvB18_tr);
  drawCenteredText("Door held unlocked", 56, u8g2_font_6x12_tf);
  drawCenteredText("turn off in the app", 63, u8g2_font_5x8_tf);
  oled.sendBuffer();
}

// Applies the website Party Mode flag. ON holds the relay energised and keeps
// the countdown out of the way; OFF restores the standard standby state.
void applyPartyMode(bool on) {
  if (on == partyMode) return;
  partyMode = on;
  heartbeatNow = true;
  if (on) {
    grantBannerActive = false;
    countdownOffsetMs = 0;
    doorUnlocked = false;
    remoteRelayOverride = true;
    setRelay(true);
    rgbGreen();
    reportSinricState(true);
    if (page == HOME && !remoteEnrollActive()) drawPartyScreen();
    Serial.println("PARTY MODE: ON - relay held unlocked.");
  } else {
    remoteRelayOverride = false;
    doorUnlocked = false;
    grantBannerActive = false;
    countdownOffsetMs = 0;
    setRelay(false);
    rgbBlue();
    reportSinricState(false);
    if (page == HOME && !remoteEnrollActive()) showAccessWaiting();
    Serial.println("PARTY MODE: OFF - auto-relock restored.");
  }
}

// Access Granted banner: the name (when known) sits under the message.
void drawGrantedScreen(const String &name) {
  oled.clearBuffer();
  // The 9x18 bold font fits the whole phrase on one line, so the banner is a
  // little larger than before without clipping the last word.
  drawCenteredFit("Access Granted", 23, u8g2_font_9x18B_tr, u8g2_font_helvB14_tr);
  if (name.length() > 0) {
    drawCenteredFit(name.c_str(), 50, u8g2_font_helvB18_tr, u8g2_font_helvB14_tr);
  }
  oled.sendBuffer();
}

// Unlocked: big UNLOCKED status, live seconds left and a draining bar.
void drawUnlockedScreen(uint32_t remainingMs) {
  uint32_t total = activeUnlockDurationMs == 0 ? 1 : (uint32_t)activeUnlockDurationMs;
  if (remainingMs > total) remainingMs = total;
  // The banner runs inside the same release window, so the seconds are scaled
  // back up to start at the full duration and still reach 0 at auto-lock.
  uint32_t totalSeconds = (uint32_t)((total + 999UL) / 1000UL);
  uint32_t seconds;
  unsigned long offset = countdownOffsetMs < total ? countdownOffsetMs : 0;
  if (offset > 0 && total > offset) {
    unsigned long span = total - offset;
    seconds = (uint32_t)(((uint64_t)remainingMs * totalSeconds + span - 1) / span);
    if (seconds > totalSeconds) seconds = totalSeconds;
  } else {
    seconds = (remainingMs + 999UL) / 1000UL;
  }
  char buf[8];
  snprintf(buf, sizeof(buf), "%lus", (unsigned long)seconds);

  oled.clearBuffer();
  drawLockIcon(107, 2, true);
  drawCenteredText("UNLOCKED", 20, u8g2_font_helvB14_tr);
  drawCenteredText(buf, 42, u8g2_font_helvB18_tr);
  oled.drawFrame(8, 52, 112, 9);
  int fill = (int)(110UL * remainingMs / total);
  if (fill > 0) oled.drawBox(9, 53, fill > 110 ? 110 : fill, 7);
  oled.sendBuffer();
  lastUnlockSecondsShown = (int)seconds;
}

// Enrollment screens: one bold header and at most one short line, both
// centred and fully cleared on every call, so no pixel is left behind.
// The remote enrollment flow asks for a larger header, and for the fingerprint
// flow a larger detail line too. The 9x18 bold font has a fixed 9 px advance,
// so 14 glyphs still fit inside the 126 px text area and nothing is clipped.
void drawEnrollScreen(const char *title, const char *detail, bool largeTitle, bool largeDetail) {
  oled.clearBuffer();
  const uint8_t *titleFont = largeTitle ? u8g2_font_9x18B_tr : u8g2_font_helvB18_tr;
  const uint8_t *detailFont = largeDetail ? u8g2_font_9x18B_tr : u8g2_font_helvB14_tr;
  if (detail == nullptr || detail[0] == '\0') {
    drawCenteredFit(title, 38, titleFont, u8g2_font_helvB14_tr);
  } else {
    drawCenteredFit(title, 28, titleFont, u8g2_font_helvB14_tr);
    drawCenteredFit(detail, 52, detailFont, u8g2_font_6x12_tf);
  }
  oled.sendBuffer();
}

// Denied: large bold message over two lines, fully cleared each time. The
// inverted frame gives the pulse its bright flash without extra timers.
void drawDeniedScreen(bool inverted) {
  oled.clearBuffer();
  if (inverted) {
    oled.setDrawColor(1);
    oled.drawBox(0, 0, 128, 64);
    oled.setDrawColor(0);
  }
  drawCenteredFit("ACCESS", 26, u8g2_font_helvB18_tr, u8g2_font_helvB14_tr);
  drawCenteredFit("DENIED", 52, u8g2_font_helvB18_tr, u8g2_font_helvB14_tr);
  oled.setDrawColor(1);
  oled.sendBuffer();
}

void drawMenuList(const char *heading, const String items[], int count, int selected) {
  oled.clearBuffer(); oled.setFont(u8g2_font_6x12_tf); oled.drawStr(0, 11, heading);
  int first = (count > 4 && selected >= 4) ? selected - 3 : 0;
  for (int row = 0; row < 4 && first + row < count; row++) {
    String line = String(first + row == selected ? "> " : "  ") + items[first + row];
    oled.drawStr(0, 25 + row * 10, line.c_str());
  }
  oled.sendBuffer();
}

// ---------------- Joystick ----------------
int joystick() {
  int x = analogRead(JOY_X), y = analogRead(JOY_Y);
  static int oldDirection = 0;
  int direction = 0;
  if (x < 1200) direction = 3;
  else if (x > 2900) direction = 4;
  else if (y < 1200) direction = 1;
  else if (y > 2900) direction = 2;
  if (direction == 0) oldDirection = 0;
  if (direction && direction != oldDirection && millis() - lastMove > 180) {
    oldDirection = direction; lastMove = millis(); return direction;
  }
  bool sw = digitalRead(JOY_SW);
  if (sw == LOW && !buttonHeld) { buttonHeld = true; longPressSent = false; buttonStart = millis(); }
  if (buttonHeld && sw == LOW && !longPressSent && millis() - buttonStart >= LONG_PRESS_MS) {
    longPressSent = true; return EV_LONGPRESS;
  }
  if (buttonHeld && sw == HIGH) { buttonHeld = false; if (!longPressSent) return EV_PRESS; }
  return EV_NONE;
}

void showHome();
bool checkCancelDuringWait() {
  if (joystick() == EV_LONGPRESS) { taskCancelled = true; showHome(); return true; }
  return false;
}

// ---------------- Screens ----------------
void showHome() {
  page = HOME; doorUnlocked = false; remoteRelayOverride = false; fpProcessed = false; setRelay(false); rgbBlue();
  grantBannerActive = false; countdownOffsetMs = 0;
  if (partyMode) {
    // Home must not lock a door that Party Mode is holding open.
    remoteRelayOverride = true;
    setRelay(true);
    rgbGreen();
    drawPartyScreen();
    return;
  }
  drawStandbyScreen();
}
void showMainMenu() {
  page = MENU; rgbBlue();
  String items[3] = {"System Status", "Relay Control", "Admin"};
  drawMenuList("MAIN MENU", items, 3, menuPosition);
}
void showLogin() {
  page = LOGIN;
  oled.clearBuffer(); oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(0, 11, "ADMIN LOGIN"); oled.drawStr(0, 24, "ENTER 4-DIGIT PIN");
  for (int i = 0; i < 4; i++) {
    int x = 13 + i * 27;
    oled.drawFrame(x, 29, 20, 23);
    char digit[2] = {pinCode[i], '\0'};
    oled.setFont(u8g2_font_7x14_tf);
    int w = oled.getStrWidth(digit);
    oled.drawStr(x + (20 - w) / 2, 46, digit);
    if (i == pinPosition) { oled.drawFrame(x - 2, 27, 24, 27); }
  }
  oled.setFont(u8g2_font_5x8_tf);
  oled.drawStr(0, 63, "UP/DN: digit  LEFT/RIGHT: box  PRESS: OK");
  oled.sendBuffer();
}
void showAdmin() {
  page = ADMIN; rgbBlue();
  String items[4] = {"Add Fingerprint", "Add RFID Card", "Remove Finger", "Remove RFID Card"};
  drawMenuList("ADMIN PANEL", items, 4, adminPosition);
}
void showStatus() {
  page = STATUS_PAGE; rgbBlue();
  uint32_t cards = prefs.getUInt("count", 0);
  if (fpReady) finger.getTemplateCount();
  String fpLine = fpReady ? "Fingerprints: " + String(finger.templateCount) : "R307S: ERROR";
  draw4("SYSTEM STATUS", "OLED: READY  RFID: READY", fpLine, "Cards: " + String(cards) + "  Hold: Home");
}
void showAccessWaiting() {
  if (partyMode) { rgbGreen(); drawPartyScreen(); return; }
  rgbBlue();
  if (!doorUnlocked) { drawStandbyScreen(); return; }
  unsigned long elapsed = millis() - unlockStarted;
  uint32_t remainingMs = elapsed >= activeUnlockDurationMs ? 0 : (uint32_t)(activeUnlockDurationMs - elapsed);
  drawUnlockedScreen(remainingMs);
}
void showRelayControl() {
  page = RELAY_CONTROL; rgbBlue();
  draw4("RELAY CONTROL", relayOn ? "RELAY: ON" : "RELAY: OFF", "Press: Toggle ON/OFF", "Hold: Home");
}

// ---------------- PIN ----------------
void loginAction(int e) {
  if (e == EV_UP || e == EV_DOWN) {
    int n = pinCode[pinPosition] - '0'; n = (n + (e == EV_UP ? 1 : 9)) % 10;
    pinCode[pinPosition] = char('0' + n); clickBeep(); showLogin();
  } else if (e == EV_LEFT || e == EV_RIGHT) {
    pinPosition = (pinPosition + (e == EV_RIGHT ? 1 : 3)) % 4; clickBeep(); showLogin();
  } else if (e == EV_PRESS) {
    if (pinPosition < 3) { pinPosition++; clickBeep(); showLogin(); }
    else if (pinCode == ADMIN_PIN) { adminPosition = 0; successBeep(); showAdmin(); }
    else {
      rgbRed(); draw4("ACCESS DENIED", "WRONG ADMIN PIN", "PIN reset to 0000", "Hold: Home"); deniedBeep();
      delay(900); pinCode = "0000"; pinPosition = 0; showLogin();
    }
  }
}

// ---------------- RFID storage ----------------
String readUID() {
  String uid = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 16) uid += "0";
    uid += String(rfid.uid.uidByte[i], HEX);
    if (i < rfid.uid.size - 1) uid += " ";
  }
  uid.toUpperCase(); return uid;
}
int cardCount() { return (int)prefs.getUInt("count", 0); }
String cardAt(int index) { String key = "card" + String(index); return prefs.getString(key.c_str(), ""); }
bool cardExists(const String &uid) { for (int i = 0; i < cardCount(); i++) if (compactUid(cardAt(i)) == compactUid(uid)) return true; return false; }
bool saveCard(const String &uid) {
  String clean = compactUid(uid);
  int count = cardCount(); if (clean.length() == 0 || count >= MAX_CARDS || cardExists(clean)) return false;
  String key = "card" + String(count); prefs.putString(key.c_str(), clean); prefs.putUInt("count", count + 1);
  clearCardTombstone(clean);
  heartbeatNow = true;
  return true;
}
bool deleteCardAt(int index) {
  int count = cardCount(); if (index < 0 || index >= count) return false;
  for (int i = index; i < count - 1; i++) { String key = "card" + String(i); prefs.putString(key.c_str(), cardAt(i + 1)); }
  String lastKey = "card" + String(count - 1); prefs.remove(lastKey.c_str()); prefs.putUInt("count", count - 1); return true;
}
void haltRFID() { rfid.PICC_HaltA(); rfid.PCD_StopCrypto1(); }

// ---------------- Add RFID ----------------
void showAddRFID() { page = ADD_RFID; rgbBlue(); drawEnrollScreen("ENROLL MODE", "TAP CARD"); }
void addCard() {
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) return;
  String uid = readUID(); bool saved = saveCard(uid); haltRFID();
  if (saved) { rgbGreen(); drawEnrollScreen("ENROLLED!", cardDisplayName(uid).c_str()); successBeep(); }
  else { rgbRed(); drawEnrollScreen("ENROLL FAILED", cardExists(uid) ? "ALREADY SAVED" : "MEMORY FULL"); deniedBeep(); }
  delay(1000); if (page == ADD_RFID) showAdmin();
}

// ---------------- Fingerprint inventory/enrollment ----------------
void refreshFingerprintIDs() {
  fingerprintIDCount = 0;
  if (!fpReady) return;
  for (int id = 1; id <= MAX_FINGERPRINT_ID; id++) {
    if (finger.loadModel(id) == FINGERPRINT_OK) fingerprintIDs[fingerprintIDCount++] = id;
    if (fingerprintIDCount >= MAX_FINGERPRINT_ID) break;
  }
  fpInventoryComplete = true;
  heartbeatNow = true;
}
int nextFingerprintID() {
  // Rescanning all 127 slots takes several seconds and delayed the enrollment
  // prompt. The cached inventory is complete after the first scan and is kept
  // current by addFingerprintInventory()/removeFingerprintInventory().
  if (!fpInventoryComplete) refreshFingerprintIDs();
  for (int id = 1; id <= MAX_FINGERPRINT_ID; id++) {
    bool used = false;
    for (int j = 0; j < fingerprintIDCount; j++) if (fingerprintIDs[j] == id) { used = true; break; }
    if (!used) return id;
  }
  return MAX_FINGERPRINT_ID + 1;
}
bool waitFinger(uint32_t timeoutMs = 30000UL) {
  unsigned long started = millis();
  while (millis() - started < timeoutMs) {
    if (checkCancelDuringWait()) return false;
    uint8_t r = finger.getImage(); if (r == FINGERPRINT_OK) return true;
    if (r != FINGERPRINT_NOFINGER) return false; delay(40);
  }
  drawEnrollScreen("ENROLL FAILED", "TIMEOUT"); return false;
}
bool waitFingerRemoval(uint32_t timeoutMs = 20000UL) {
  drawEnrollScreen("LIFT FINGER");
  unsigned long started = millis();
  while (millis() - started < timeoutMs) {
    if (checkCancelDuringWait()) return false;
    if (finger.getImage() == FINGERPRINT_NOFINGER) { delay(300); return true; }
    delay(40);
  }
  drawEnrollScreen("ENROLL FAILED", "TIMEOUT"); return false;
}
void enrollFingerprint() {
  if (!fpReady) { rgbRed(); drawEnrollScreen("ENROLL FAILED", "NO SENSOR"); deniedBeep(); delay(900); showAdmin(); return; }
  int id = nextFingerprintID();
  if (id > MAX_FINGERPRINT_ID) { rgbRed(); drawEnrollScreen("ENROLL FAILED", "MEMORY FULL"); deniedBeep(); delay(900); showAdmin(); return; }
  taskCancelled = false; rgbBlue(); drawEnrollScreen("ENROLL MODE", "PLACE FINGER");
  if (!waitFinger()) { if (taskCancelled) return; deniedBeep(); delay(700); showAdmin(); return; }
  uint8_t r = finger.image2Tz(1);
  if (r != FINGERPRINT_OK) { drawEnrollScreen("ENROLL FAILED", "TRY AGAIN"); deniedBeep(); delay(900); showAdmin(); return; }
  successBeep(); if (!waitFingerRemoval()) { if (taskCancelled) return; deniedBeep(); delay(700); showAdmin(); return; }
  drawEnrollScreen("PLACE FINGER", "AGAIN");
  if (!waitFinger()) { if (taskCancelled) return; deniedBeep(); delay(700); showAdmin(); return; }
  r = finger.image2Tz(2);
  if (r != FINGERPRINT_OK) { drawEnrollScreen("ENROLL FAILED", "TRY AGAIN"); deniedBeep(); delay(900); showAdmin(); return; }
  r = finger.createModel();
  if (r != FINGERPRINT_OK) { drawEnrollScreen("ENROLL FAILED", "TRY AGAIN"); deniedBeep(); delay(1000); showAdmin(); return; }
  r = finger.storeModel(id);
  if (r == FINGERPRINT_OK) { rgbGreen(); drawEnrollScreen("ENROLLED!", fingerDisplayName(id).c_str()); Serial.printf("Fingerprint saved, ID: %d\n", id); addFingerprintInventory(id); successBeep(); }
  else { rgbRed(); drawEnrollScreen("ENROLL FAILED", "NOT SAVED"); deniedBeep(); }
  delay(1100); if (page == ADMIN) showAdmin();
}

// ---------------- Remove fingerprint ----------------
void showRemoveFP() {
  page = REMOVE_FP; rgbBlue(); refreshFingerprintIDs();
  if (fingerprintIDCount == 0) { draw4("REMOVE FINGER", "No fingerprints saved", "Add one first", "Hold: Home"); return; }
  if (removeFpPosition >= fingerprintIDCount) removeFpPosition = 0;
  int id = fingerprintIDs[removeFpPosition];
  draw4("REMOVE FINGERPRINT", "Saved: " + String(fingerprintIDCount), "Fingerprint ID: " + String(id), "UP/DN select PRESS delete");
}
void removeFingerprintAction(int e) {
  if (fingerprintIDCount == 0) { if (e == EV_PRESS) showAdmin(); return; }
  if (e == EV_UP || e == EV_DOWN) {
    removeFpPosition = (removeFpPosition + (e == EV_DOWN ? 1 : fingerprintIDCount - 1)) % fingerprintIDCount;
    clickBeep(); showRemoveFP();
  } else if (e == EV_PRESS) {
    int id = fingerprintIDs[removeFpPosition]; uint8_t r = finger.deleteModel(id);
    if (r == FINGERPRINT_OK) { rgbGreen(); draw4("FINGER REMOVED", "Deleted ID:", String(id), ""); removeFingerprintInventory(id); successBeep(); }
    else { rgbRed(); draw4("DELETE FAILED", "Sensor error", "ID: " + String(id), ""); deniedBeep(); }
    delay(1000); showRemoveFP();
  }
}

// ---------------- Remove RFID ----------------
void showRemoveRFID() {
  page = REMOVE_RFID; rgbBlue(); int count = cardCount();
  if (count == 0) { draw4("REMOVE RFID", "No cards saved", "Add a card first", "Hold: Home"); return; }
  if (removeCardPosition >= count) removeCardPosition = count - 1;
  draw4("REMOVE RFID CARD", "Card " + String(removeCardPosition + 1) + " of " + String(count), cardAt(removeCardPosition), "UP/DN select PRESS delete");
}
void removeRFIDAction(int e) {
  int count = cardCount(); if (count == 0) { if (e == EV_PRESS) showAdmin(); return; }
  if (e == EV_UP || e == EV_DOWN) { removeCardPosition = (removeCardPosition + (e == EV_DOWN ? 1 : count - 1)) % count; clickBeep(); showRemoveRFID(); }
  else if (e == EV_PRESS) {
    String uid = cardAt(removeCardPosition);
    if (deleteCardAt(removeCardPosition)) { rgbGreen(); draw4("RFID REMOVED", "Deleted Card " + String(removeCardPosition + 1), uid, ""); successBeep(); }
    else { rgbRed(); draw4("DELETE FAILED", "Please retry", "", ""); deniedBeep(); }
    delay(900); if (removeCardPosition >= cardCount() && removeCardPosition > 0) removeCardPosition--; showRemoveRFID();
  }
}

// ---------------- Credential policy sync ----------------
String compactUid(const String &uid) {
  // Match the website's normalisation: separators (space, colon, dash) are not
  // part of a UID. This keeps a policy UID, an NVS card and a fresh scan
  // comparable even when they were written in different formats.
  String out = "";
  for (size_t i = 0; i < uid.length(); i++) {
    char c = uid.charAt(i);
    if (c == ' ' || c == ':' || c == '-' || c == '_' || c == '.') continue;
    out += c;
  }
  out.toUpperCase();
  return out;
}

// Same idea as compactUid for Bluetooth identifiers (MAC, identity address or
// IRK handle). The website stores them in the same compact uppercase form.
String normalizeBleId(const String &value) {
  String out = "";
  for (size_t i = 0; i < value.length(); i++) {
    char c = value.charAt(i);
    if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) {
      if (c >= 'a' && c <= 'z') c = c - 'a' + 'A';
      out += c;
    }
  }
  if (out.length() > 64) out = out.substring(0, 64);
  return out;
}

// Fixed-buffer normalisers for the scan path and the peer table. They never
// allocate heap memory, so BLE advertisements cannot fragment the TLS heap.
bool normalizeBleIdCharsToBuf(const char *value, char *out, size_t outSize) {
  if (out == nullptr || outSize < 2 || value == nullptr) return false;
  size_t used = 0;
  for (const char *p = value; *p; p++) {
    char c = *p;
    if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) {
      if (c >= 'a' && c <= 'z') c = c - 'a' + 'A';
      if (used + 1 >= outSize) return false;
      out[used++] = c;
    }
  }
  out[used] = '\0';
  return used >= 4;
}

bool normalizeBleIdToBuf(const String &value, char *out, size_t outSize) {
  return normalizeBleIdCharsToBuf(value.c_str(), out, outSize);
}

// CSV membership for a fixed ID without building a temporary String.
bool csvHasFixed(const String &csv, const char *value) {
  if (csv.length() == 0 || value == nullptr || value[0] == '\0') return false;
  size_t valueLen = strlen(value);
  int start = 0;
  while (start < (int)csv.length()) {
    int comma = csv.indexOf(',', start);
    int end = comma < 0 ? (int)csv.length() : comma;
    if (end - start == (int)valueLen) {
      bool same = true;
      for (size_t k = 0; k < valueLen; k++) {
        if (csv.charAt(start + k) != value[k]) { same = false; break; }
      }
      if (same) return true;
    }
    if (comma < 0) break;
    start = comma + 1;
  }
  return false;
}

String normalizeBleIdCsv(const String &csv) {
  String out = "";
  int start = 0;
  while (start < (int)csv.length()) {
    int comma = csv.indexOf(',', start);
    String token = normalizeBleId(comma < 0 ? csv.substring(start) : csv.substring(start, comma));
    start = comma < 0 ? (int)csv.length() : comma + 1;
    if (token.length() == 0) continue;
    if (out.length() > 0) out += ",";
    out += token;
  }
  return out;
}

// Normalises a whole CSV of UIDs with compactUid, so a policy entry written
// with separators or lower case still matches a stored card and a fresh scan.
String compactUidCsv(const String &csv) {
  String out = "";
  int start = 0;
  while (start < (int)csv.length()) {
    int comma = csv.indexOf(',', start);
    String token = compactUid(comma < 0 ? csv.substring(start) : csv.substring(start, comma));
    start = comma < 0 ? (int)csv.length() : comma + 1;
    if (token.length() == 0) continue;
    if (out.length() > 0) out += ",";
    out += token;
  }
  return out;
}

bool csvHas(const String &csv, const String &value) {
  if (csv.length() == 0 || value.length() == 0) return false;
  return ("," + csv + ",").indexOf("," + value + ",") >= 0;
}

String removeFromCsv(const String &csv, const String &target) {
  if (csv.length() == 0 || target.length() == 0) return csv;
  String out = "";
  int start = 0;
  while (start < (int)csv.length()) {
    int comma = csv.indexOf(',', start);
    String token = comma < 0 ? csv.substring(start) : csv.substring(start, comma);
    start = comma < 0 ? (int)csv.length() : comma + 1;
    token.trim();
    if (token.length() == 0 || token == target) continue;
    if (out.length() > 0) out += ",";
    out += token;
  }
  return out;
}

void clearCardTombstone(const String &uid) {
  String clean = compactUid(uid);
  if (clean.length() == 0) return;
  String updated = removeFromCsv(deniedCards, clean);
  if (updated != deniedCards) {
    deniedCards = updated;
    if (prefsReady) prefs.putString("denyCards", deniedCards);
  }
}

bool cardDenied(const String &uid) {
  return csvHas(deniedCards, compactUid(uid));
}

bool fingerprintDenied(int id) {
  // No policy stored yet: every slot is denied instead of implicitly allowed.
  // This keeps a revoked fingerprint from unlocking while the server policy is
  // missing, stale or still being deployed.
  if (!accessPolicyApplied) return true;
  return csvHas(deniedFingerprints, String(id));
}

void savePolicyValue(const char *key, const String &value, String &current) {
  if (current == value) return;
  current = value;
  if (prefsReady) prefs.putString(key, value);
}

// Physically drops revoked cards from the NVS allow-list. The deny-list keeps
// them blocked, but a revoked entry otherwise keeps consuming one of the
// MAX_CARDS slots forever, and a full list is what made a newly permitted card
// "recognised but denied".
void pruneDeniedCards() {
  if (!prefsReady) return;
  for (int i = cardCount() - 1; i >= 0; i--) {
    String uid = compactUid(cardAt(i));
    if (uid.length() == 0) { deleteCardAt(i); heartbeatNow = true; continue; }
    if (!cardDenied(uid)) continue;
    deleteCardAt(i);
    heartbeatNow = true;
    Serial.println("POLICY: removed revoked card " + uid);
  }
}

// Cards the website currently permits. A card created or re-created in the
// website is not in the controller's NVS yet; adding it here is what makes it
// unlock on the next scan instead of being read (and logged) but denied because
// cardExists() only knew the locally enrolled list. Denied cards are never added.
void syncAllowedCards(const String &csv) {
  if (csv.length() == 0) return;
  pruneDeniedCards();
  int start = 0;
  while (start < (int)csv.length()) {
    int comma = csv.indexOf(',', start);
    String uid = compactUid(comma < 0 ? csv.substring(start) : csv.substring(start, comma));
    start = comma < 0 ? (int)csv.length() : comma + 1;
    if (uid.length() == 0 || cardDenied(uid) || cardExists(uid)) continue;
    if (cardCount() >= MAX_CARDS) {
      // Make room by dropping a card the server does not permit. Every permitted
      // card is in this CSV, so such an entry is revoked, deleted or foreign and
      // must not keep a valid card out of the allow-list.
      int evict = -1;
      for (int i = 0; i < cardCount(); i++) {
        if (!csvHas(csv, compactUid(cardAt(i)))) { evict = i; break; }
      }
      if (evict < 0) {
        Serial.println("POLICY: allow-list is full of permitted cards; cannot add " + uid);
        break;
      }
      Serial.println("POLICY: evicted stale card " + compactUid(cardAt(evict)));
      deleteCardAt(evict);
      heartbeatNow = true;
    }
    if (saveCard(uid)) {
      heartbeatNow = true;
      Serial.println("POLICY: added allowed card " + uid);
    }
  }
}

void applyAccessPolicy(const String &responseBody) {
  String policy = jsonObjectField(responseBody, "accessPolicy");
  if (policy.length() == 0) {
    // The server omitted the policy (older deployment or a failed policy pass).
    // Keep the stored deny-list; print it because a controller that has never
    // received one now denies every fingerprint by design.
    Serial.println("POLICY: heartbeat carried no accessPolicy; keeping stored deny-list.");
    return;
  }

  String cards = compactUidCsv(jsonStringField(policy, "disabledCards"));
  String fingerprints = jsonStringField(policy, "disabledFingerprints");

  savePolicyValue("denyCards", cards, deniedCards);
  savePolicyValue("denyFp", fingerprints, deniedFingerprints);

  accessPolicyApplied = true;
  if (prefsReady) prefs.putBool("policyOk", true);

  // A revoked card must not keep occupying one of the MAX_CARDS NVS slots: a
  // full list made every newly permitted card impossible to add, so it was read
  // (and logged) but always denied. Drop revoked entries before syncing.
  pruneDeniedCards();

  // Order matters: the deny-list is stored before the allow-list is applied, so
  // a UID that is both denied and permitted is never added to the local list.
  // The allow-list must be applied on every beat: a revoked card is pruned from
  // NVS, so without this call an unrevoked card stayed missing from the local
  // list ("policy refused card missing from allow-list") until a restart.
  syncAllowedCards(compactUidCsv(jsonStringField(policy, "allowedCards")));

  // Active phones may unlock. Disabled phones stay in the peer table so their
  // rotating RPA still resolves to a known identity (and is refused, not logged
  // as an unknown device). Persisted IRKs arrive with every policy so a reset
  // NVS or reflashed controller recovers RPA resolution without re-pairing.
  String activeProximity = jsonStringField(policy, "activeProximity");
  String disabledProximity = jsonStringField(policy, "disabledProximity");
  String proximityIrks = jsonStringField(policy, "proximityIrks");
  syncProximityPolicy(activeProximity, disabledProximity, proximityIrks);
}

String cardsInventory() {
  String out = "";
  out.reserve(64);
  int count = cardCount();
  for (int i = 0; i < count; i++) {
    String clean = compactUid(cardAt(i));
    if (clean.length() == 0) continue;
    if (out.length() > 0) out += ",";
    out += clean;
  }
  return out;
}

String fingerprintsInventory() {
  String out = "";
  out.reserve(64 + fingerprintIDCount * 4);
  for (int i = 0; i < fingerprintIDCount; i++) {
    if (out.length() > 0) out += ",";
    out += String(fingerprintIDs[i]);
  }
  return out;
}

// Published on every heartbeat so the website can list and back up phones that
// were paired before the credential row was saved, and can recover missing
// IRKs after a reset. Format: ID=IRK,ID=IRK (IRK omitted when unavailable).
String proximityInventory() {
  String out = "";
  lockProximity();
  out.reserve(proximityPeerCount * 46);
  for (int i = 0; i < proximityPeerCount; i++) {
    if (proximityPeers[i].id[0] == '\0') continue;
    if (out.length() > 0) out += ",";
    out += proximityPeers[i].id;
    out += "=";
    if (proximityPeers[i].hasIrk) {
      char hex[33];
      irkBytesToHex(proximityPeers[i].irk, hex);
      out += hex;
    }
  }
  unlockProximity();
  return out;
}

void addFingerprintInventory(int id) {
  for (int i = 0; i < fingerprintIDCount; i++) {
    if (fingerprintIDs[i] == id) return;
  }
  if (fingerprintIDCount < MAX_FINGERPRINT_ID) fingerprintIDs[fingerprintIDCount++] = id;
  heartbeatNow = true;
}

void removeFingerprintInventory(int id) {
  for (int i = 0; i < fingerprintIDCount; i++) {
    if (fingerprintIDs[i] != id) continue;
    for (int j = i; j < fingerprintIDCount - 1; j++) fingerprintIDs[j] = fingerprintIDs[j + 1];
    fingerprintIDCount--;
    heartbeatNow = true;
    return;
  }
}

int cardIndexByUid(const String &uid) {
  String target = compactUid(uid);
  if (target.length() == 0) return -1;
  for (int i = 0; i < cardCount(); i++) {
    if (compactUid(cardAt(i)) == target) return i;
  }
  return -1;
}

void clearAllCards() {
  int count = cardCount();
  for (int i = 0; i < count; i++) {
    String key = "card" + String(i);
    prefs.remove(key.c_str());
  }
  prefs.putUInt("count", 0);
  heartbeatNow = true;
}

// Deletes one credential or every credential of a type. Returns an empty string
// on success, otherwise the error code reported to the website.
String executeCredentialDelete(const String &commandType, const String &uid, int templateId) {
  if (commandType == "delete-proximity" || commandType == "clear-proximity") {
    // Remove the persisted identity + IRK and its BLE bond so a deleted phone
    // stops resolving, and clear the cached label so a re-pair uses the new one.
    if (commandType == "delete-proximity") {
      String clean = normalizeBleId(uid);
      if (clean.length() >= 4) {
        if (prefsReady) {
          String key = nameKey("prox", clean);
          prefs.remove(key.c_str());
        }
        removeProximityPeer(clean, true);
      }
    } else {
      clearProximityPeers(true);
    }
    heartbeatNow = true;
    homeRestoreAt = millis() + 1500UL;
    Serial.printf("REMOTE DELETE: proximity %s removed.\n", commandType.c_str());
    draw4("PROXIMITY REMOVED", "Cloud delete", "", "Hold: MENU");
    return "";
  }

  if (commandType == "delete-rfid") {
    int index = cardIndexByUid(uid);
    // Not found is success: the website asked for the credential to be absent.
    if (index >= 0 && !deleteCardAt(index)) return "card-delete-failed";
    heartbeatNow = true;
    homeRestoreAt = millis() + 1500UL;
    Serial.printf("REMOTE DELETE: RFID %s removed.\n", uid.c_str());
    draw4("RFID REMOVED", "Cloud delete", compactUid(uid), "Hold: MENU");
    return "";
  }

  if (commandType == "clear-rfid") {
    clearAllCards();
    homeRestoreAt = millis() + 1500UL;
    Serial.println("REMOTE DELETE: all RFID cards removed.");
    draw4("RFID CLEARED", "All cards removed", "", "Hold: MENU");
    return "";
  }

  if (!fpReady) return "fingerprint-sensor-unavailable";

  if (commandType == "delete-fingerprint") {
    if (templateId < 1 || templateId > MAX_FINGERPRINT_ID) return "invalid-fingerprint-id";
    // Not found is success: the credential is already absent.
    if (finger.loadModel(templateId) == FINGERPRINT_OK) {
      if (finger.deleteModel(templateId) != FINGERPRINT_OK) return "fingerprint-delete-failed";
    }
    removeFingerprintInventory(templateId);
    heartbeatNow = true;
    homeRestoreAt = millis() + 1500UL;
    Serial.printf("REMOTE DELETE: fingerprint slot %d removed.\n", templateId);
    draw4("FINGER REMOVED", "Sensor ID: " + String(templateId), "Cloud delete", "Hold: MENU");
    return "";
  }

  if (commandType == "clear-fingerprint") {
    if (finger.emptyDatabase() != FINGERPRINT_OK) return "fingerprint-clear-failed";
    fingerprintIDCount = 0;
    fpInventoryComplete = true;
    heartbeatNow = true;
    homeRestoreAt = millis() + 1500UL;
    Serial.println("REMOTE DELETE: all fingerprint templates removed.");
    draw4("FINGERPRINTS CLEARED", "All templates removed", "", "Hold: MENU");
    return "";
  }

  return "unsupported-command";
}

// The R307S cannot list its templates in one command. Scan one slot at a time
// while the controller is idle, so the first heartbeat after boot can publish
// fingerprints that were enrolled locally before the website existed.
void serviceFingerprintInventory() {
  if (!fpReady || fpInventoryComplete || remoteEnrollActive() || page != HOME || doorUnlocked) return;
  if (millis() - fpInventoryLastAt < 180) return;
  fpInventoryLastAt = millis();

  int id = fpInventoryNextId++;
  if (finger.loadModel(id) == FINGERPRINT_OK) addFingerprintInventory(id);
  if (fpInventoryNextId > MAX_FINGERPRINT_ID) {
    fpInventoryComplete = true;
    heartbeatNow = true;
    Serial.printf("SUPABASE: fingerprint inventory complete (%d saved).\n", fingerprintIDCount);
  }
}

// ---------------- Credential display names ----------------
// The name an administrator gave a credential in the website arrives with the
// enrollment command's label. It is kept in NVS so the OLED can show it later.
String nameKey(const String &kind, const String &ref) {
  String key = (kind == "rfid")
    ? ("nR" + compactUid(ref))
    : (kind == "prox" ? ("nP" + normalizeBleId(ref)) : ("nF" + ref));
  if (key.length() > 15) key = key.substring(0, 15);
  return key;
}
String credentialName(const String &kind, const String &ref) {
  if (!prefsReady) return "";
  return prefs.getString(nameKey(kind, ref).c_str(), "");
}
void rememberCredentialName(const String &kind, const String &ref, const String &name) {
  if (!prefsReady) return;
  String clean = name;
  clean.trim();
  if (clean.length() == 0) return;
  prefs.putString(nameKey(kind, ref).c_str(), clean.substring(0, 24));
}
String cardDisplayName(const String &uid) {
  String name = credentialName("rfid", uid);
  if (name.length() > 0) return name;
  String clean = compactUid(uid);
  if (clean.length() > 4) clean = clean.substring(clean.length() - 4);
  return "Card " + clean;
}
String fingerDisplayName(int id) {
  String name = credentialName("fp", String(id));
  if (name.length() > 0) return name;
  return "Fingerprint " + String(id);
}

// Shows the Access Granted banner. The countdown starts after the banner ends.
void showGrantedScreen(const String &name) {
  grantBannerActive = true;
  grantBannerStartedAt = millis();
  drawGrantedScreen(name);
}

// ---------------- Access/relay ----------------
void granted(const String &name) {
  activeUnlockDurationMs = configuredUnlockDurationMs;
  remoteRelayOverride = false;
  doorUnlocked = true;
  unlockStarted = millis();
  setRelay(true);
  rgbGreen();
  countdownOffsetMs = 0;
  grantBannerActive = false;
  if (page == HOME) {
    // A release too short for the banner goes straight to the countdown.
    if (activeUnlockDurationMs > GRANT_BANNER_MS + 500) showGrantedScreen(name);
    else drawUnlockedScreen(activeUnlockDurationMs);
  }
  else {
    String holdLine = "Auto OFF " + String(configuredUnlockDurationMs / 1000.0f, 1) + "s";
    draw4("ACCESS GRANTED", "DOOR: UNLOCKED", "RELAY: ON", holdLine);
  }
  Serial.println("ACCESS GRANTED - RELAY ON");
  successBeep();
  reportSinricState(true);
}
void denied() {
  doorUnlocked = false; setRelay(false); rgbRed();
  // A short two-frame pulse: normal, then inverted, so a rejected scan reads
  // clearly. The total wait is the same 700 ms, so no timer changes.
  drawDeniedScreen();
  Serial.println("ACCESS DENIED"); deniedBeep();
  delay(220);
  drawDeniedScreen(true);
  delay(120);
  drawDeniedScreen(false);
  delay(360);
  if (partyMode) {
    // Party Mode is never interrupted by a rejected scan: the relay stays on.
    setRelay(true);
    rgbGreen();
    if (page == HOME) drawPartyScreen();
    return;
  }
  if (page == HOME) showAccessWaiting();
}
void accessRFID() {
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) return;
  String uid = readUID(); Serial.print("Scanned UID: "); Serial.println(uid);
  bool known = cardExists(uid);
  bool revoked = cardDenied(uid);
  bool allowed = known && !revoked;
  if (revoked) Serial.println("POLICY: refused revoked card " + compactUid(uid));
  else if (!known) Serial.println("POLICY: refused card missing from allow-list " + compactUid(uid));
  haltRFID();
  queueLocalAccessEvent("rfid", compactUid(uid), allowed);
  if (allowed) granted(cardDisplayName(uid)); else denied();
}
void accessFingerprint() {
  if (!fpReady) return;
  uint8_t r = finger.getImage();
  if (r == FINGERPRINT_NOFINGER) { fpProcessed = false; return; }
  if (r != FINGERPRINT_OK || fpProcessed) return;
  fpProcessed = true; draw4("FINGER DETECTED", "Verifying...", "Please wait", "");
  r = finger.image2Tz(1);
  if (r != FINGERPRINT_OK) {
    queueLocalAccessEvent("fingerprint", "unknown", false);
    denied();
    return;
  }
  r = finger.fingerFastSearch();
  if (r == FINGERPRINT_OK) {
    Serial.print("Fingerprint ID: "); Serial.println(finger.fingerID);
    bool revoked = fingerprintDenied(finger.fingerID);
    bool allowed = !revoked;
    if (revoked) {
      Serial.println(accessPolicyApplied
        ? "POLICY: refused revoked fingerprint slot " + String(finger.fingerID)
        : "POLICY: refused fingerprint slot " + String(finger.fingerID) + " (no policy applied yet)");
    }
    queueLocalAccessEvent("fingerprint", String(finger.fingerID), allowed);
    if (allowed) granted(fingerDisplayName(finger.fingerID)); else denied();
  } else if (r == FINGERPRINT_NOTFOUND) {
    queueLocalAccessEvent("fingerprint", "unknown", false);
    denied();
  }
}

// ---------------- Push exit switch (GPIO 3) ----------------
// A request-to-exit button wired from GPIO 3 to GND. Pressing it releases the
// door locally and queues an exit event for the next heartbeat. The event is
// queued even before NTP is ready: its timestamp is sent empty and the edge
// function stamps the receipt time, so an exit press is never lost.
void serviceExitSwitch() {
  static bool lastPressed = false;
  static bool reported = false;
  static unsigned long changedAt = 0;
  const bool pressed = digitalRead(EXIT_SWITCH_PIN) == LOW;
  if (pressed != lastPressed) {
    lastPressed = pressed;
    changedAt = millis();
    return;
  }
  if (millis() - changedAt < EXIT_DEBOUNCE_MS) return;
  if (!pressed) { reported = false; return; }
  if (reported) return;
  reported = true;
  Serial.println("EXIT SWITCH: GPIO 3 pressed - releasing door");
  queueLocalAccessEvent("exit", "gpio-3", true);
  clickBeep();
  granted("Exit Button");
}

// ---------------- BLE proximity pairing and scanning ----------------
// A BLE server is used only during pairing mode. Outside that window the
// controller scans in a dedicated FreeRTOS task pinned to core 0, so the main
// camera / fingerprint / RFID loop on core 1 is never blocked.
String formatBleAddress(const uint8_t *addr) {
  char buffer[18];
  snprintf(buffer, sizeof(buffer), "%02X:%02X:%02X:%02X:%02X:%02X",
           addr[0], addr[1], addr[2], addr[3], addr[4], addr[5]);
  return String(buffer);
}

#if defined(CONFIG_NIMBLE_ENABLED)
// NimBLE stores BLE addresses least-significant byte first. Print them in the
// usual AA:BB:CC:DD:EE:FF display order used by the website and NVS.
String formatNimbleAddress(const ble_addr_t &addr) {
  char buffer[18];
  snprintf(buffer, sizeof(buffer), "%02X:%02X:%02X:%02X:%02X:%02X",
           addr.val[5], addr.val[4], addr.val[3], addr.val[2], addr.val[1], addr.val[0]);
  return String(buffer);
}
#endif

void lockProximity() {
  if (proximityMutex) xSemaphoreTake(proximityMutex, portMAX_DELAY);
}

void unlockProximity() {
  if (proximityMutex) xSemaphoreGive(proximityMutex);
}

bool parseHexBytes(const String &hex, uint8_t *out, int byteCount) {
  if ((int)hex.length() != byteCount * 2) return false;
  for (int i = 0; i < byteCount; i++) {
    int hi = hex.charAt(i * 2);
    int lo = hex.charAt(i * 2 + 1);
    int hv = (hi >= '0' && hi <= '9') ? hi - '0' : (hi >= 'A' && hi <= 'F') ? hi - 'A' + 10 :
             (hi >= 'a' && hi <= 'f') ? hi - 'a' + 10 : -1;
    int lv = (lo >= '0' && lo <= '9') ? lo - '0' : (lo >= 'A' && lo <= 'F') ? lo - 'A' + 10 :
             (lo >= 'a' && lo <= 'f') ? lo - 'a' + 10 : -1;
    if (hv < 0 || lv < 0) return false;
    out[i] = (uint8_t)((hv << 4) | lv);
  }
  return true;
}

String normalizeIrkHex(const String &value) {
  String out = "";
  for (size_t i = 0; i < value.length(); i++) {
    char c = value.charAt(i);
    if (c >= 'a' && c <= 'f') c = c - 'a' + 'A';
    if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'F')) out += c;
  }
  if (out.length() != 32) return "";
  return out;
}

// Bluedroid stores SMP keys little-endian; the hex form used by the website and
// by the AES resolver is big-endian (the order printed by the Bluetooth spec).
String irkBytesToHexStandard(const uint8_t raw[16]) {
  String out = "";
  for (int i = 15; i >= 0; i--) {
    char buf[3];
    snprintf(buf, sizeof(buf), "%02X", raw[i]);
    out += buf;
  }
  return out;
}

bool aesRpaHash(const uint8_t key[16], const uint8_t prand[3], uint8_t hashOut[3]) {
  uint8_t block[16] = {0};
  uint8_t encrypted[16] = {0};
  block[13] = prand[0];
  block[14] = prand[1];
  block[15] = prand[2];
  mbedtls_aes_context aes;
  mbedtls_aes_init(&aes);
  int rc = mbedtls_aes_setkey_enc(&aes, key, 128);
  if (rc == 0) rc = mbedtls_aes_crypt_ecb(&aes, MBEDTLS_AES_ENCRYPT, block, encrypted);
  mbedtls_aes_free(&aes);
  if (rc != 0) return false;
  hashOut[0] = encrypted[13];
  hashOut[1] = encrypted[14];
  hashOut[2] = encrypted[15];
  return true;
}

// Resolves a Resolvable Private Address (RPA) against a standard hex IRK.
// The address is the compact uppercase form (12 hex chars, display order).
int hexNibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

bool parseFixedHex(const char *hex, uint8_t *out, int byteCount) {
  if (hex == nullptr || out == nullptr) return false;
  if ((int)strlen(hex) != byteCount * 2) return false;
  for (int i = 0; i < byteCount; i++) {
    int hi = hexNibble(hex[i * 2]);
    int lo = hexNibble(hex[i * 2 + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return true;
}

// Checks one address byte order. An RPA has the top 2 bits of its most
// significant octet set to 01, prand in the top 3 bytes and hash in the low 3.
bool rpaMatchesIrkOrdered(const uint8_t addr[6], const uint8_t key[16]) {
  if ((addr[0] & 0xC0) != 0x40) return false;
  uint8_t prand[3] = {addr[0], addr[1], addr[2]};
  uint8_t hash[3] = {0, 0, 0};
  if (aesRpaHash(key, prand, hash) && memcmp(hash, &addr[3], 3) == 0) return true;
  // Accept the reversed key too, so either bond-store byte order can match.
  uint8_t reversed[16];
  for (int i = 0; i < 16; i++) reversed[i] = key[15 - i];
  return aesRpaHash(reversed, prand, hash) && memcmp(hash, &addr[3], 3) == 0;
}

// Fixed-buffer version used by the BLE scan path. No String allocation.
// Both address byte orders are tried so a core that reports scan addresses
// least-significant byte first still resolves the phone's RPA.
bool rpaMatchesIrkBytes(const char *normalizedAddr, const uint8_t key[16]) {
  uint8_t addr[6];
  if (!parseFixedHex(normalizedAddr, addr, 6)) return false;
  if (rpaMatchesIrkOrdered(addr, key)) return true;
  uint8_t rev[6];
  for (int i = 0; i < 6; i++) rev[i] = addr[5 - i];
  return rpaMatchesIrkOrdered(rev, key);
}

bool rpaMatchesIrk(const String &normalizedAddr, const String &irkHex) {
  uint8_t addr[6];
  uint8_t key[16];
  if (!parseHexBytes(normalizedAddr, addr, 6)) return false;
  if (!parseHexBytes(irkHex, key, 16)) return false;
  if (rpaMatchesIrkOrdered(addr, key)) return true;
  uint8_t rev[6];
  for (int i = 0; i < 6; i++) rev[i] = addr[5 - i];
  return rpaMatchesIrkOrdered(rev, key);
}

bool irkHexToBytes(const String &hex, uint8_t out[16]) {
  String clean = normalizeIrkHex(hex);
  if (clean.length() != 32) return false;
  return parseHexBytes(clean, out, 16);
}

void irkBytesToHex(const uint8_t bytes[16], char out[33]) {
  static const char digits[] = "0123456789ABCDEF";
  for (int i = 0; i < 16; i++) {
    out[i * 2] = digits[(bytes[i] >> 4) & 0x0F];
    out[i * 2 + 1] = digits[bytes[i] & 0x0F];
  }
  out[32] = '\0';
}

#if defined(CONFIG_BLUEDROID_ENABLED)
// Read the bonded identity address and IRK for a peer seen as any address
// (its bond address, its static identity address, or a current RPA).
bool readBondDetails(const String &peer, String &canonicalId, String &irkHex) {
  int num = esp_ble_get_bond_device_num();
  if (num <= 0) return false;
  if (num > 32) num = 32;
  esp_ble_bond_dev_t *list = (esp_ble_bond_dev_t *)calloc((size_t)num, sizeof(esp_ble_bond_dev_t));
  if (!list) return false;
  int count = num;
  esp_err_t err = esp_ble_get_bond_device_list(&count, list);
  if (err != ESP_OK) {
    free(list);
    return false;
  }
  String want = normalizeBleId(peer);
  bool found = false;
  for (int i = 0; i < count; i++) {
    String bondAddr = formatBleAddress(list[i].bd_addr);
    bool hasPid = (list[i].bond_key.key_mask & ESP_BLE_ID_KEY_MASK) != 0;
    String staticAddr = hasPid ? formatBleAddress(list[i].bond_key.pid_key.static_addr) : String("");
    String bondId = normalizeBleId(bondAddr);
    String staticId = normalizeBleId(staticAddr);
    if (staticId == "000000000000") staticId = "";
    String candidateIrk = "";
    if (hasPid) {
      bool nonzero = false;
      for (int k = 0; k < 16; k++) {
        if (list[i].bond_key.pid_key.irk[k] != 0) { nonzero = true; break; }
      }
      if (nonzero) candidateIrk = irkBytesToHexStandard(list[i].bond_key.pid_key.irk);
    }
    // The connected address can be the phone's current RPA while the bond entry
    // stores its identity address. Resolve that RPA with the stored IRK too.
    bool matches = (bondId == want) || (staticId.length() == 12 && staticId == want) ||
                   (candidateIrk.length() == 32 && rpaMatchesIrk(want, candidateIrk));
    if (!matches) continue;
    found = true;
    canonicalId = (staticId.length() == 12) ? staticAddr : bondAddr;
    if (candidateIrk.length() == 32) irkHex = candidateIrk;
    break;
  }
  free(list);
  return found;
}

void deleteBleBondForPeer(const String &peer) {
  int num = esp_ble_get_bond_device_num();
  if (num <= 0) return;
  if (num > 32) num = 32;
  esp_ble_bond_dev_t *list = (esp_ble_bond_dev_t *)calloc((size_t)num, sizeof(esp_ble_bond_dev_t));
  if (!list) return;
  int count = num;
  if (esp_ble_get_bond_device_list(&count, list) == ESP_OK) {
    String want = normalizeBleId(peer);
    for (int i = 0; i < count; i++) {
      bool hasPid = (list[i].bond_key.key_mask & ESP_BLE_ID_KEY_MASK) != 0;
      String bondId = normalizeBleId(formatBleAddress(list[i].bd_addr));
      String staticId = hasPid ? normalizeBleId(formatBleAddress(list[i].bond_key.pid_key.static_addr)) : "";
      String candidateIrk = "";
      if (hasPid) {
        bool nonzero = false;
        for (int k = 0; k < 16; k++) {
          if (list[i].bond_key.pid_key.irk[k] != 0) { nonzero = true; break; }
        }
        if (nonzero) candidateIrk = irkBytesToHexStandard(list[i].bond_key.pid_key.irk);
      }
      bool matches = (bondId == want) || (staticId.length() == 12 && staticId == want) ||
                     (candidateIrk.length() == 32 && rpaMatchesIrk(want, candidateIrk));
      if (matches) {
        esp_ble_remove_bond_device(list[i].bd_addr);
      }
    }
  }
  free(list);
}
#elif defined(CONFIG_NIMBLE_ENABLED)
// NimBLE has no Bluedroid bond list API. Read bonded peer security records
// from the NimBLE store instead and keep the same canonical ID + IRK format.
// NimBLE exposes the stored peer security records through ble_store_iterate().
// Iterating them directly avoids a second keyed lookup that can miss a record
// when the bond was written by the NVS store backend.
int collectNimbleBonds() {
  memset(&nimbleBondsCache, 0, sizeof(nimbleBondsCache));
  auto callback = [](int objType, union ble_store_value *val, void *cookie) -> int {
    if (objType != BLE_STORE_OBJ_TYPE_PEER_SEC || val == nullptr || cookie == nullptr) return 0;
    NimbleBondList *list = static_cast<NimbleBondList *>(cookie);
    if (list->count >= PROXIMITY_BOND_LIST_MAX) return 1;
    const struct ble_store_value_sec &sec = val->sec;
    bool hasAddr = sec.peer_addr.val[0] || sec.peer_addr.val[1] || sec.peer_addr.val[2] ||
                   sec.peer_addr.val[3] || sec.peer_addr.val[4] || sec.peer_addr.val[5];
    if (!hasAddr) return 0;
    NimbleBondEntry &entry = list->entries[list->count];
    memset(&entry, 0, sizeof(entry));
    entry.addr = sec.peer_addr;
    if (sec.irk_present) {
      bool nonzero = false;
      for (int k = 0; k < 16; k++) {
        if (sec.irk[k] != 0) { nonzero = true; break; }
      }
      if (nonzero) {
        memcpy(entry.irk, sec.irk, 16);
        entry.hasIrk = true;
      }
    }
    list->count++;
    return 0;
  };
  int rc = ble_store_iterate(BLE_STORE_OBJ_TYPE_PEER_SEC, callback, &nimbleBondsCache);
  return (rc == 0 && nimbleBondsCache.count > 0) ? nimbleBondsCache.count : 0;
}

String nimbleBondIrkHex(const uint8_t irk[16], bool present) {
  if (!present) return "";
  bool nonzero = false;
  for (int k = 0; k < 16; k++) {
    if (irk[k] != 0) { nonzero = true; break; }
  }
  if (!nonzero) return "";
  // NimBLE stores the over-the-air little-endian key; reverse it to the
  // standard big-endian hex form used by the server and the AES resolver.
  return irkBytesToHexStandard(irk);
}

bool readBondDetails(const String &peer, String &canonicalId, String &irkHex) {
  String want = normalizeBleId(peer);
  if (want.length() == 0) return false;
  int count = collectNimbleBonds();
  if (count <= 0) return false;
  for (int i = 0; i < count; i++) {
    String bondAddr = formatNimbleAddress(nimbleBondsCache.entries[i].addr);
    String bondId = normalizeBleId(bondAddr);
    String candidateIrk = nimbleBondIrkHex(nimbleBondsCache.entries[i].irk, nimbleBondsCache.entries[i].hasIrk);
    bool matches = (bondId == want) ||
                   (candidateIrk.length() == 32 && rpaMatchesIrk(want, candidateIrk));
    if (!matches) continue;
    canonicalId = bondAddr;
    if (candidateIrk.length() == 32) irkHex = candidateIrk;
    return true;
  }
  return false;
}

void deleteBleBondForPeer(const String &peer) {
  String want = normalizeBleId(peer);
  if (want.length() == 0) return;
  int count = collectNimbleBonds();
  if (count <= 0) return;
  for (int i = 0; i < count; i++) {
    String bondId = normalizeBleId(formatNimbleAddress(nimbleBondsCache.entries[i].addr));
    String candidateIrk = nimbleBondIrkHex(nimbleBondsCache.entries[i].irk, nimbleBondsCache.entries[i].hasIrk);
    bool matches = (bondId == want) ||
                   (candidateIrk.length() == 32 && rpaMatchesIrk(want, candidateIrk));
    if (matches) ble_store_util_delete_peer(&nimbleBondsCache.entries[i].addr);
  }
}
#else
bool readBondDetails(const String &peer, String &canonicalId, String &irkHex) {
  (void)peer; (void)canonicalId; (void)irkHex;
  return false;
}
void deleteBleBondForPeer(const String &peer) { (void)peer; }
#endif

void saveProximityPeersNvsLocked() {
  if (!prefsReady) return;
  prefs.putUInt("pCount", (uint32_t)proximityPeerCount);
  for (int i = 0; i < MAX_PROXIMITY_PEERS; i++) {
    char idKey[10];
    char irkKey[11];
    snprintf(idKey, sizeof(idKey), "pId%d", i);
    snprintf(irkKey, sizeof(irkKey), "pIrk%d", i);
    if (i < proximityPeerCount) {
      prefs.putString(idKey, proximityPeers[i].id);
      if (proximityPeers[i].hasIrk) {
        char hex[33];
        irkBytesToHex(proximityPeers[i].irk, hex);
        prefs.putString(irkKey, hex);
      } else {
        prefs.remove(irkKey);
      }
    } else {
      prefs.remove(idKey);
      prefs.remove(irkKey);
    }
  }
}

int findProximityPeerIndexLocked(const char *id) {
  if (id == nullptr || id[0] == '\0') return -1;
  for (int i = 0; i < proximityPeerCount; i++) {
    if (strcmp(proximityPeers[i].id, id) == 0) return i;
  }
  return -1;
}

bool upsertProximityPeerFixedLocked(const char *id, const uint8_t *irk, bool persist) {
  char clean[PROXIMITY_ID_BUF];
  if (!normalizeBleIdCharsToBuf(id, clean, sizeof(clean))) return false;
  int index = findProximityPeerIndexLocked(clean);
  if (index >= 0) {
    if (irk != nullptr && (!proximityPeers[index].hasIrk ||
        memcmp(proximityPeers[index].irk, irk, 16) != 0)) {
      memcpy(proximityPeers[index].irk, irk, 16);
      proximityPeers[index].hasIrk = true;
      if (persist) saveProximityPeersNvsLocked();
      return true;
    }
    return false;
  }
  if (proximityPeerCount < MAX_PROXIMITY_PEERS) {
    index = proximityPeerCount++;
  } else {
    // Prefer replacing an entry without an IRK, otherwise the last entry.
    index = MAX_PROXIMITY_PEERS - 1;
    for (int i = 0; i < proximityPeerCount; i++) {
      if (!proximityPeers[i].hasIrk) { index = i; break; }
    }
  }
  strncpy(proximityPeers[index].id, clean, PROXIMITY_ID_BUF - 1);
  proximityPeers[index].id[PROXIMITY_ID_BUF - 1] = '\0';
  if (irk != nullptr) {
    memcpy(proximityPeers[index].irk, irk, 16);
    proximityPeers[index].hasIrk = true;
  } else {
    memset(proximityPeers[index].irk, 0, 16);
    proximityPeers[index].hasIrk = false;
  }
  if (persist) saveProximityPeersNvsLocked();
  return true;
}

bool upsertProximityPeerLocked(const String &id, const String &irk, bool persist) {
  uint8_t bytes[16];
  bool hasIrk = irkHexToBytes(irk, bytes);
  return upsertProximityPeerFixedLocked(id.c_str(), hasIrk ? bytes : nullptr, persist);
}

void removeProximityPeerLocked(const String &id, bool persist) {
  char clean[PROXIMITY_ID_BUF];
  if (!normalizeBleIdToBuf(id, clean, sizeof(clean))) return;
  int index = findProximityPeerIndexLocked(clean);
  if (index >= 0) {
    for (int i = index; i < proximityPeerCount - 1; i++) proximityPeers[i] = proximityPeers[i + 1];
    memset(&proximityPeers[proximityPeerCount - 1], 0, sizeof(ProximityPeerRecord));
    proximityPeerCount--;
  }
  String updated = removeFromCsv(activeProximityIds, String(clean));
  if (updated != activeProximityIds) {
    activeProximityIds = updated;
    if (prefsReady) prefs.putString("proxPeers", activeProximityIds);
  }
  String updatedPending = removeFromCsv(proximityLocalPendingIds, String(clean));
  if (updatedPending != proximityLocalPendingIds) {
    proximityLocalPendingIds = updatedPending;
    if (prefsReady) prefs.putString("proxPend", proximityLocalPendingIds);
  }
  if (persist) saveProximityPeersNvsLocked();
  deleteBleBondForPeer(String(clean));
  clearProximityResolveCache();
}

void clearProximityPeersLocked(bool persist) {
  for (int i = 0; i < proximityPeerCount; i++) {
    if (proximityPeers[i].id[0] != '\0') deleteBleBondForPeer(String(proximityPeers[i].id));
    memset(&proximityPeers[i], 0, sizeof(ProximityPeerRecord));
  }
  proximityPeerCount = 0;
  activeProximityIds = "";
  proximityLocalPendingIds = "";
  if (prefsReady) {
    prefs.putString("proxPeers", "");
    prefs.putString("proxOff", "");
    prefs.putString("proxPend", "");
  }
  disabledProximityIds = "";
  if (persist) saveProximityPeersNvsLocked();
  clearProximityResolveCache();
}

void upsertProximityPeer(const String &id, const String &irk, bool persist) {
  lockProximity();
  upsertProximityPeerLocked(id, irk, persist);
  unlockProximity();
}

void removeProximityPeer(const String &id, bool persist) {
  lockProximity();
  removeProximityPeerLocked(id, persist);
  unlockProximity();
}

void clearProximityPeers(bool persist) {
  lockProximity();
  clearProximityPeersLocked(persist);
  unlockProximity();
}

// Restores the peer table from NVS. Older firmware only stored the active CSV
// in proxPeers: those IDs are migrated into the new table with an empty IRK so
// existing pairings keep working until the server sends their persisted IRKs.
void loadProximityPeersNvs() {
  proximityPeerCount = 0;
  memset(proximityPeers, 0, sizeof(proximityPeers));
  if (!prefsReady) return;
  int count = (int)prefs.getUInt("pCount", 0);
  if (count > MAX_PROXIMITY_PEERS) count = MAX_PROXIMITY_PEERS;
  for (int i = 0; i < count; i++) {
    char idKey[10];
    char irkKey[11];
    snprintf(idKey, sizeof(idKey), "pId%d", i);
    snprintf(irkKey, sizeof(irkKey), "pIrk%d", i);
    String idString = prefs.getString(idKey, "");
    char id[PROXIMITY_ID_BUF];
    if (!normalizeBleIdToBuf(idString, id, sizeof(id))) continue;
    uint8_t irk[16];
    bool hasIrk = irkHexToBytes(prefs.getString(irkKey, ""), irk);
    if (proximityPeerCount < MAX_PROXIMITY_PEERS) {
      strncpy(proximityPeers[proximityPeerCount].id, id, PROXIMITY_ID_BUF - 1);
      proximityPeers[proximityPeerCount].id[PROXIMITY_ID_BUF - 1] = '\0';
      if (hasIrk) memcpy(proximityPeers[proximityPeerCount].irk, irk, 16);
      proximityPeers[proximityPeerCount].hasIrk = hasIrk;
      proximityPeerCount++;
    }
  }
  if (proximityPeerCount == 0 && activeProximityIds.length() > 0) {
    int start = 0;
    while (start < (int)activeProximityIds.length()) {
      int comma = activeProximityIds.indexOf(',', start);
      String token = comma < 0 ? activeProximityIds.substring(start)
                               : activeProximityIds.substring(start, comma);
      start = comma < 0 ? (int)activeProximityIds.length() : comma + 1;
      char id[PROXIMITY_ID_BUF];
      if (normalizeBleIdToBuf(token, id, sizeof(id)) && proximityPeerCount < MAX_PROXIMITY_PEERS) {
        strncpy(proximityPeers[proximityPeerCount].id, id, PROXIMITY_ID_BUF - 1);
        proximityPeers[proximityPeerCount].id[PROXIMITY_ID_BUF - 1] = '\0';
        proximityPeers[proximityPeerCount].hasIrk = false;
        proximityPeerCount++;
      }
    }
    saveProximityPeersNvsLocked();
  }
}

// Applies the server's BLE policy in one locked pass: active IDs gate unlocks,
// disabled IDs stay resolvable (so their phone is never mistaken for a new
// device), and persisted IRKs are restored into the peer table.
// True when the policy IRK CSV has an entry whose ID matches the peer.
bool proximityIrkCsvHasId(const String &irkCsv, const char *peerId) {
  if (peerId == nullptr || peerId[0] == '\0') return false;
  int start = 0;
  while (start < (int)irkCsv.length()) {
    int comma = irkCsv.indexOf(',', start);
    String entry = irkCsv.substring(start, comma < 0 ? irkCsv.length() : comma);
    start = comma < 0 ? (int)irkCsv.length() : comma + 1;
    int eq = entry.indexOf('=');
    if (eq < 0) continue;
    char id[PROXIMITY_ID_BUF];
    if (!normalizeBleIdToBuf(entry.substring(0, eq), id, sizeof(id))) continue;
    if (strcmp(id, peerId) == 0) return true;
  }
  return false;
}

// The Supabase heartbeat accessPolicy is the single source of truth. Peers not
// listed in activeProximity or disabledProximity are removed from RAM, NVS and
// the bond store. An IRK is kept only when proximityIrks carries it this beat;
// a stale key can therefore never survive a delete or re-pair.
void syncProximityPolicy(const String &activeCsv, const String &disabledCsv, const String &irkCsv) {
  String active = normalizeBleIdCsv(activeCsv);
  String disabled = normalizeBleIdCsv(disabledCsv);
  lockProximity();
  if (disabledProximityIds != disabled) {
    disabledProximityIds = disabled;
    if (prefsReady) prefs.putString("proxOff", disabled);
  }
  // Local pending IDs are legacy only. The server policy now decides access.
  if (proximityLocalPendingIds.length() > 0) {
    proximityLocalPendingIds = "";
    if (prefsReady) prefs.putString("proxPend", "");
  }
  bool changed = false;
  if (activeProximityIds != active) {
    activeProximityIds = active;
    if (prefsReady) prefs.putString("proxPeers", active);
    changed = true;
  }

  int activeCount = 0;
  int disabledCount = 0;
  int irkCount = 0;
  int start = 0;
  while (start < (int)active.length()) {
    int comma = active.indexOf(',', start);
    String token = active.substring(start, comma < 0 ? active.length() : comma);
    start = comma < 0 ? (int)active.length() : comma + 1;
    activeCount++;
    if (upsertProximityPeerLocked(token, "", false)) changed = true;
  }

  start = 0;
  while (start < (int)disabled.length()) {
    int comma = disabled.indexOf(',', start);
    String token = disabled.substring(start, comma < 0 ? disabled.length() : comma);
    start = comma < 0 ? (int)disabled.length() : comma + 1;
    disabledCount++;
    if (upsertProximityPeerLocked(token, "", false)) changed = true;
  }

  // Apply server IRKs only to peers that are in the current active/disabled policy.
  start = 0;
  while (start < (int)irkCsv.length()) {
    int comma = irkCsv.indexOf(',', start);
    String entry = irkCsv.substring(start, comma < 0 ? irkCsv.length() : comma);
    start = comma < 0 ? (int)irkCsv.length() : comma + 1;
    int eq = entry.indexOf('=');
    if (eq < 0) continue;
    char idBuf[PROXIMITY_ID_BUF];
    if (!normalizeBleIdToBuf(entry.substring(0, eq), idBuf, sizeof(idBuf))) continue;
    int index = findProximityPeerIndexLocked(idBuf);
    if (index < 0) continue;
    String irkHex = normalizeIrkHex(entry.substring(eq + 1));
    uint8_t irk[16];
    if (irkHex.length() != 32 || !irkHexToBytes(irkHex, irk)) continue;
    irkCount++;
    if (!proximityPeers[index].hasIrk ||
        memcmp(proximityPeers[index].irk, irk, 16) != 0) {
      memcpy(proximityPeers[index].irk, irk, 16);
      proximityPeers[index].hasIrk = true;
      changed = true;
    }
  }

  // Clear any IRK the server no longer sends, then remove peers that are no
  // longer present in activeProximity or disabledProximity.
  int pruned = 0;
  for (int i = 0; i < proximityPeerCount; ) {
    char id[PROXIMITY_ID_BUF];
    strncpy(id, proximityPeers[i].id, PROXIMITY_ID_BUF - 1);
    id[PROXIMITY_ID_BUF - 1] = '\0';
    bool inPolicy = csvHasFixed(active, id) || csvHasFixed(disabled, id);
    if (!inPolicy) {
      if (prefsReady) {
        String key = nameKey("prox", String(id));
        prefs.remove(key.c_str());
      }
      deleteBleBondForPeer(String(id));
      for (int j = i; j < proximityPeerCount - 1; j++) proximityPeers[j] = proximityPeers[j + 1];
      memset(&proximityPeers[proximityPeerCount - 1], 0, sizeof(ProximityPeerRecord));
      proximityPeerCount--;
      pruned++;
      changed = true;
      continue;
    }
    if (proximityPeers[i].hasIrk && !proximityIrkCsvHasId(irkCsv, id)) {
      memset(proximityPeers[i].irk, 0, 16);
      proximityPeers[i].hasIrk = false;
      changed = true;
    }
    i++;
  }
  if (changed) saveProximityPeersNvsLocked();
  int peersNow = proximityPeerCount;
  unlockProximity();
  if (changed) clearProximityResolveCache();
  Serial.printf("PROXIMITY: policy sync active=%d disabled=%d irks=%d peers=%d pruned=%d changed=%d\n",
                activeCount, disabledCount, irkCount, peersNow, pruned, changed ? 1 : 0);
}

void logProximityPeerTable(const char *tag) {
  lockProximity();
  Serial.printf("PROXIMITY: peer table (%s): %d peer(s)\n", tag, proximityPeerCount);
  for (int i = 0; i < proximityPeerCount; i++) {
    Serial.printf("PROXIMITY:   peer[%d]=%s irk=%s\n", i, proximityPeers[i].id,
                  proximityPeers[i].hasIrk ? "yes" : "no");
  }
  unlockProximity();
}

void logProximityBondStore(const char *tag) {
#if defined(CONFIG_BLUEDROID_ENABLED)
  Serial.printf("PROXIMITY: bond store (%s): %d bond(s)\n", tag, esp_ble_get_bond_device_num());
#elif defined(CONFIG_NIMBLE_ENABLED)
  int count = collectNimbleBonds();
  Serial.printf("PROXIMITY: bond store (%s): count=%d\n", tag, count);
  for (int i = 0; i < count; i++) {
    String irk = nimbleBondIrkHex(nimbleBondsCache.entries[i].irk, nimbleBondsCache.entries[i].hasIrk);
    Serial.printf("PROXIMITY:   bond[%d]=%s type=%u irk=%s\n", i,
                  formatNimbleAddress(nimbleBondsCache.entries[i].addr).c_str(),
                  (unsigned)nimbleBondsCache.entries[i].addr.type,
                  irk.length() == 32 ? "yes" : "no");
  }
#else
  Serial.printf("PROXIMITY: bond store (%s): unsupported stack\n", tag);
#endif
}

// Bond IRKs are a fallback only. Merge fills an IRK for a peer that already
// exists in the server policy and currently has no IRK. It never adds a
// bond-only peer and never overwrites the server IRK: doing either left stale
// peers or a wrong key that broke RPA matching for a valid phone.
bool mergeBondIrkIntoPolicyPeer(const char *id, const uint8_t *irk, bool hasIrk) {
  if (id == nullptr || id[0] == '\0' || irk == nullptr || !hasIrk) return false;
  bool updated = false;
  lockProximity();
  if (csvHasFixed(activeProximityIds, id) || csvHasFixed(disabledProximityIds, id)) {
    int index = findProximityPeerIndexLocked(id);
    if (index >= 0 && !proximityPeers[index].hasIrk) {
      memcpy(proximityPeers[index].irk, irk, 16);
      proximityPeers[index].hasIrk = true;
      updated = true;
    }
  }
  unlockProximity();
  return updated;
}

int mergeProximityBondIrks(const char *tag) {
  int merged = 0;
  int skippedStale = 0;
#if defined(CONFIG_BLUEDROID_ENABLED)
  int num = esp_ble_get_bond_device_num();
  if (num > 0) {
    if (num > PROXIMITY_BOND_LIST_MAX) num = PROXIMITY_BOND_LIST_MAX;
    esp_ble_bond_dev_t *list = (esp_ble_bond_dev_t *)calloc((size_t)num, sizeof(esp_ble_bond_dev_t));
    if (list != nullptr) {
      int count = num;
      if (esp_ble_get_bond_device_list(&count, list) == ESP_OK) {
        for (int i = 0; i < count; i++) {
          bool hasPid = (list[i].bond_key.key_mask & ESP_BLE_ID_KEY_MASK) != 0;
          String bondAddr = formatBleAddress(list[i].bd_addr);
          String staticAddr = hasPid ? formatBleAddress(list[i].bond_key.pid_key.static_addr) : String("");
          char id[PROXIMITY_ID_BUF];
          if (normalizeBleIdToBuf(staticAddr, id, sizeof(id)) == false) {
            if (!normalizeBleIdToBuf(bondAddr, id, sizeof(id))) continue;
          }
          uint8_t irk[16];
          bool hasIrk = false;
          if (hasPid) {
            String irkHex = irkBytesToHexStandard(list[i].bond_key.pid_key.irk);
            hasIrk = irkHexToBytes(irkHex, irk);
          }
          if (mergeBondIrkIntoPolicyPeer(id, irk, hasIrk)) merged++;
          else skippedStale++;
        }
      }
      free(list);
    }
  }
#elif defined(CONFIG_NIMBLE_ENABLED)
  int bondCount = collectNimbleBonds();
  for (int i = 0; i < bondCount; i++) {
    String bondAddr = formatNimbleAddress(nimbleBondsCache.entries[i].addr);
    char id[PROXIMITY_ID_BUF];
    if (!normalizeBleIdToBuf(bondAddr, id, sizeof(id))) continue;
    String irkHex = nimbleBondIrkHex(nimbleBondsCache.entries[i].irk, nimbleBondsCache.entries[i].hasIrk);
    uint8_t irk[16];
    bool hasIrk = irkHexToBytes(irkHex, irk);
    if (mergeBondIrkIntoPolicyPeer(id, irk, hasIrk)) merged++;
    else skippedStale++;
  }
#endif
  if (merged > 0) {
    lockProximity();
    saveProximityPeersNvsLocked();
    unlockProximity();
    clearProximityResolveCache();
  }
  Serial.printf("PROXIMITY: bond IRK merge (%s): %d peer(s) updated, %d bond(s) ignored (not in policy or IRK already set)\n", tag, merged, skippedStale);
  return merged;
}

void recordProximityPeer(const String &address) {
  String formatted = address;
  formatted.trim();
  formatted.toUpperCase();
  if (formatted.length() < 4) return;
  lockProximity();
  proximityPeerAddress = formatted;
  unlockProximity();
}

void setProximityPairReply(const String &reply) {
  lockProximity();
  String previous = proximityPairReply;
  proximityPairReply = reply;
  unlockProximity();
  if (proximityCharacteristic) proximityCharacteristic->setValue(reply.c_str());
  Serial.printf("BLE[%lu ms]: pairing reply %s -> %s\n", (unsigned long)millis(),
                previous.c_str(), reply.c_str());
}

void recordProximityPair(const String &address) {
  if (!proximityPairingActive) return;
  String formatted = address;
  formatted.trim();
  formatted.toUpperCase();
  if (formatted.length() < 4) return;
  lockProximity();
  proximityPairAddress = formatted;
  proximityPairDetected = true;
  proximityPairDetectedAt = millis();
  unlockProximity();
  Serial.print("BLE: phone connected - ");
  Serial.println(formatted);
}

class ProximityServerCallbacks : public BLEServerCallbacks {
#if defined(CONFIG_BLUEDROID_ENABLED)
  void onConnect(BLEServer *pServer, esp_ble_gatts_cb_param_t *param) {
    (void)pServer;
    if (param != nullptr) {
      String peer = formatBleAddress(param->connect.remote_bda);
      recordProximityPeer(peer);
      // Ask for a bonded encrypted link while pairing so the phone distributes
      // its IRK. Just Works (NoInputNoOutput) is used; no passkey is displayed.
      if (proximityPairingActive) {
        esp_ble_set_encryption(param->connect.remote_bda, ESP_BLE_SEC_ENCRYPT);
      }
      // Older commands without a pairing code keep the previous behavior.
      if (proximityPairCode.length() == 0) recordProximityPair(peer);
    }
  }
  void onDisconnect(BLEServer *pServer) {
    (void)pServer;
    Serial.println("BLE: phone disconnected.");
    if (proximityPairingActive && proximityBleReady) {
      BLEDevice::startAdvertising();
    }
  }
#elif defined(CONFIG_NIMBLE_ENABLED)
  void onConnect(BLEServer *pServer, ble_gap_conn_desc *desc) override {
    (void)pServer;
    if (desc == nullptr) return;
    String peer = formatNimbleAddress(desc->peer_id_addr);
    String ota = formatNimbleAddress(desc->peer_ota_addr);
    recordProximityPeer(peer);
    bool pairing = false;
    bool legacyNoCode = false;
    lockProximity();
    proximityPairLinkConnected = true;
    proximityPairConnHandle = desc->conn_handle;
    proximityPairSecurityDone = false;
    proximityPairConnParamsRequested = false;
    proximityPairConnectedAt = millis();
    pairing = proximityPairingActive;
    legacyNoCode = (proximityPairCode.length() == 0);
    // Do not send a Security Request here. An early request races with GATT
    // service discovery on a second phone and can drop the link before the
    // pairing code is written. The encrypted characteristic triggers bonding
    // when the browser reads or writes it.
    unlockProximity();
    Serial.printf("BLE[%lu ms]: phone connected - peer=%s ota=%s conn=%u itvl=%u latency=%u timeout=%u encrypted=%d bonded=%d authenticated=%d keySize=%u pairing=%d codeRequired=%d\n",
                  (unsigned long)millis(), peer.c_str(), ota.c_str(), (unsigned)desc->conn_handle,
                  (unsigned)desc->conn_itvl, (unsigned)desc->conn_latency,
                  (unsigned)desc->supervision_timeout,
                  desc->sec_state.encrypted, desc->sec_state.bonded,
                  desc->sec_state.authenticated, (unsigned)desc->sec_state.key_size,
                  pairing ? 1 : 0, legacyNoCode ? 0 : 1);
    // Older commands without a pairing code keep the old connect-only flow.
    if (legacyNoCode) recordProximityPair(peer);
    else if (pairing) Serial.printf("BLE[%lu ms]: waiting for browser GATT read/write (security starts on encrypted access).\n", (unsigned long)millis());
  }
  void onDisconnect(BLEServer *pServer, ble_gap_conn_desc *desc) override {
    (void)pServer;
    String peer = desc ? formatNimbleAddress(desc->peer_id_addr) : String("");
    Serial.printf("BLE[%lu ms]: phone disconnected - %s (conn=%u encrypted=%d bonded=%d keySize=%u).\n",
                  (unsigned long)millis(), peer.c_str(),
                  desc ? (unsigned)desc->conn_handle : 0u,
                  desc ? desc->sec_state.encrypted : 0,
                  desc ? desc->sec_state.bonded : 0,
                  desc ? (unsigned)desc->sec_state.key_size : 0u);
    lockProximity();
    proximityPairLinkConnected = false;
    proximityPairBondRequested = false;
    proximityPairSecurityDone = false;
    proximityPairConnParamsRequested = false;
    proximityPairConnectedAt = 0;
    if (desc == nullptr || proximityPairConnHandle == desc->conn_handle) {
      proximityPairConnHandle = 0xFFFF;
    }
    unlockProximity();
    // Do not start advertising inside the NimBLE GAP callback. The main loop
    // checks every 250 ms and starts fresh advertising with clean state.
    // If no valid pairing write happened on this link, clear any stale error
    // reply so the next connection starts from WAITING again.
    bool resetReply = false;
    lockProximity();
    if (!proximityPairDetected && proximityPairReply != "WAITING") {
      proximityPairReply = "WAITING";
      resetReply = true;
    }
    unlockProximity();
    if (resetReply) {
      if (proximityCharacteristic) proximityCharacteristic->setValue("WAITING");
      Serial.printf("BLE[%lu ms]: pairing reply reset to WAITING after incomplete link.\n",
                    (unsigned long)millis());
    }
    if (proximityPairingActive && proximityBleReady) {
      Serial.printf("BLE[%lu ms]: pairing link closed; main loop will re-advertise.\n",
                    (unsigned long)millis());
    }
  }
  void onMtuChanged(BLEServer *pServer, ble_gap_conn_desc *desc, uint16_t mtu) override {
    (void)pServer;
    Serial.printf("BLE[%lu ms]: GATT MTU %u on conn %u.\n", (unsigned long)millis(), (unsigned)mtu,
                  desc ? (unsigned)desc->conn_handle : 0u);
  }
#endif
};

// Web Bluetooth writes ENROLL:<code> to the characteristic. The code is a
// one-time secret delivered in the pairing command, so a random nearby phone
// cannot claim the link by connecting alone. On success the characteristic
// returns OK:<phone BLE address> for the browser to read.
class ProximityCharacteristicCallbacks : public BLECharacteristicCallbacks {
  void handleWrite(BLECharacteristic *characteristic, const String &descPeer,
                   bool fromNimble, uint16_t connHandle, bool encrypted, bool bonded) {
    if (characteristic == nullptr) return;
    if (!proximityPairingActive || !proximityBleReady) {
      Serial.printf("BLE[%lu ms]: pairing write ignored; window is closed (peer=%s encrypted=%d bonded=%d).\n",
                    (unsigned long)millis(), descPeer.length() ? descPeer.c_str() : "?",
                    encrypted ? 1 : 0, bonded ? 1 : 0);
      return;
    }
    if (descPeer.length() >= 4) recordProximityPeer(descPeer);
    String value = String(characteristic->getValue().c_str());
    value.trim();
    Serial.printf("BLE[%lu ms]: GATT write received (len=%u encrypted=%d bonded=%d peer=%s value=%s).\n",
                  (unsigned long)millis(), (unsigned)value.length(), encrypted ? 1 : 0, bonded ? 1 : 0,
                  descPeer.length() ? descPeer.c_str() : "?",
                  value.startsWith("ENROLL:") ? "ENROLL:..." : "(unexpected)");
    String code = "";
    lockProximity();
    code = proximityPairCode;
    unlockProximity();
    String expected = "ENROLL:" + code;
    if (code.length() == 0 || value != expected) {
      Serial.printf("BLE[%lu ms]: pairing code rejected (value length=%u expected length=%u codeLen=%u encrypted=%d bonded=%d).\n",
                    (unsigned long)millis(), (unsigned)value.length(),
                    (unsigned)expected.length(), (unsigned)code.length(),
                    encrypted ? 1 : 0, bonded ? 1 : 0);
      setProximityPairReply("ERR:bad-code");
      return;
    }
    String peer = descPeer;
    lockProximity();
    if (fromNimble) {
      proximityPairConnHandle = connHandle;
      proximityPairLinkConnected = true;
      if (!encrypted || !bonded) proximityPairBondRequested = true;
    }
    if (peer.length() < 4) peer = proximityPeerAddress;
    unlockProximity();
    if (peer.length() < 4) {
      setProximityPairReply("ERR:no-peer");
      Serial.println("BLE: pairing write had no peer address.");
      return;
    }
    String response = "OK:" + peer;
    setProximityPairReply(response);
    recordProximityPair(peer);
    Serial.printf("BLE[%lu ms]: pairing code accepted for %s (encrypted=%d bonded=%d); waiting for bond store.\n",
                  (unsigned long)millis(), peer.c_str(), encrypted ? 1 : 0, bonded ? 1 : 0);
  }
public:
  void onWrite(BLECharacteristic *characteristic) override {
    handleWrite(characteristic, "", false, 0, false, false);
  }
#if defined(CONFIG_NIMBLE_ENABLED)
  void onWrite(BLECharacteristic *characteristic, ble_gap_conn_desc *desc) override {
    String peer = desc ? formatNimbleAddress(desc->peer_id_addr) : String("");
    handleWrite(characteristic, peer, desc != nullptr,
                desc ? desc->conn_handle : 0,
                desc ? desc->sec_state.encrypted : false,
                desc ? desc->sec_state.bonded : false);
  }
  void onRead(BLECharacteristic *characteristic, ble_gap_conn_desc *desc) override {
    if (desc == nullptr) return;
    // NimBLE can replace the characteristic value with the written payload
    // after onWrite. Put the explicit reply back before the browser reads it.
    lockProximity();
    String reply = proximityPairReply;
    unlockProximity();
    if (characteristic) characteristic->setValue(reply.c_str());
    Serial.printf("BLE[%lu ms]: GATT read from %s (encrypted=%d bonded=%d) reply=%s\n",
                  (unsigned long)millis(),
                  formatNimbleAddress(desc->peer_id_addr).c_str(),
                  desc->sec_state.encrypted, desc->sec_state.bonded, reply.c_str());
  }
#endif
};

#if defined(CONFIG_NIMBLE_ENABLED)
class ProximitySecurityCallbacks : public BLESecurityCallbacks {
public:
  bool onSecurityRequest() override {
    Serial.println("BLE: phone requested security.");
    return true;
  }
  void onAuthenticationComplete(ble_gap_conn_desc *desc) override {
    if (desc == nullptr) {
      Serial.println("BLE: pairing callback without connection info.");
      return;
    }
    Serial.printf("BLE: pairing state peer=%s encrypted=%d bonded=%d authenticated=%d keySize=%u\n",
                  formatNimbleAddress(desc->peer_id_addr).c_str(),
                  desc->sec_state.encrypted, desc->sec_state.bonded,
                  desc->sec_state.authenticated, desc->sec_state.key_size);
    lockProximity();
    proximityPairSecurityDone = true;
    unlockProximity();
  }
};

#if defined(CONFIG_NIMBLE_ENABLED)
// Read-only GAP diagnostic listener. Logs the exact disconnect reason and
// connection parameter changes from NimBLE without consuming the event.
int proximityGapEventHandler(struct ble_gap_event *event, void *param) {
  (void)param;
  if (event == nullptr) return 0;
  switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
      Serial.printf("BLE[%lu ms]: GAP connect status=%d conn=%u\n",
                    (unsigned long)millis(), event->connect.status,
                    (unsigned)event->connect.conn_handle);
      break;
    case BLE_GAP_EVENT_DISCONNECT:
      Serial.printf("BLE[%lu ms]: GAP disconnect reason=0x%x conn=%u\n",
                    (unsigned long)millis(), (unsigned)event->disconnect.reason,
                    (unsigned)event->disconnect.conn.conn_handle);
      break;
    case BLE_GAP_EVENT_CONN_UPDATE_REQ:
      if (event->conn_update_req.peer_params != nullptr) {
        Serial.printf("BLE[%lu ms]: GAP phone asked interval=%u-%u latency=%u timeout=%u\n",
                      (unsigned long)millis(),
                      (unsigned)event->conn_update_req.peer_params->itvl_min,
                      (unsigned)event->conn_update_req.peer_params->itvl_max,
                      (unsigned)event->conn_update_req.peer_params->latency,
                      (unsigned)event->conn_update_req.peer_params->supervision_timeout);
      }
      break;
    case BLE_GAP_EVENT_CONN_UPDATE:
      Serial.printf("BLE[%lu ms]: GAP conn update status=%d conn=%u\n",
                    (unsigned long)millis(), event->conn_update.status,
                    (unsigned)event->conn_update.conn_handle);
      break;
    case BLE_GAP_EVENT_ENC_CHANGE:
      Serial.printf("BLE[%lu ms]: GAP encryption change status=%d conn=%u\n",
                    (unsigned long)millis(), event->enc_change.status,
                    (unsigned)event->enc_change.conn_handle);
      break;
    case BLE_GAP_EVENT_MTU:
      Serial.printf("BLE[%lu ms]: GAP ATT MTU=%u conn=%u\n",
                    (unsigned long)millis(), (unsigned)event->mtu.value,
                    (unsigned)event->mtu.conn_handle);
      break;
    case BLE_GAP_EVENT_SUBSCRIBE:
      Serial.printf("BLE[%lu ms]: GAP subscribe conn=%u handle=%u notify=%d indicate=%d\n",
                    (unsigned long)millis(), (unsigned)event->subscribe.conn_handle,
                    (unsigned)event->subscribe.attr_handle,
                    event->subscribe.cur_notify, event->subscribe.cur_indicate);
      break;
    case BLE_GAP_EVENT_REPEAT_PAIRING:
      Serial.printf("BLE[%lu ms]: GAP repeat pairing (old bond found on controller).\n",
                    (unsigned long)millis());
      break;
    default:
      break;
  }
  return 0;
}
#endif

class ProximityDeviceCallbacks : public BLEDeviceCallbacks {
public:
  int onStoreStatus(struct ble_store_status_event *event, void *arg) override {
    if (event != nullptr) {
      if (event->event_code == BLE_STORE_EVENT_FULL) {
        Serial.printf("BLE: bond store full (type=%d); evicting oldest bond.\n", event->full.obj_type);
      } else if (event->event_code == BLE_STORE_EVENT_OVERFLOW) {
        Serial.printf("BLE ERROR: bond store overflow (type=%d).\n", event->overflow.obj_type);
      }
    }
    return ble_store_util_status_rr(event, arg);
  }
};
#endif

void setupProximityBle() {
  if (proximityBleReady) return;
  String bleName = "MH-Pair-" + String(DEVICE_ID);
  if (bleName.length() > 28) bleName = bleName.substring(0, 28);
  if (!BLEDevice::init(bleName.c_str())) {
    Serial.println("BLE ERROR: controller initialization failed.");
    return;
  }
  Serial.printf("BLE: controller initialized as %s\n", bleName.c_str());
#if defined(CONFIG_NIMBLE_ENABLED)
  int mtuRc = BLEDevice::setMTU(PROXIMITY_PREFERRED_MTU);
  Serial.printf("BLE: preferred MTU set to %u (rc=%d)\n",
                (unsigned)PROXIMITY_PREFERRED_MTU, mtuRc);
  BLEDevice::setCustomGapHandler(proximityGapEventHandler);
#endif
#if defined(CONFIG_NIMBLE_ENABLED)
  // Bond with LE Secure Connections Just Works (no passkey, no MITM) and ask
  // the phone for its Identity Resolving Key (IRK). Set the NimBLE fields
  // directly so BLEServer does not force a security request on connect before
  // the browser has discovered the service and written the pairing code.
  ble_hs_cfg.sm_bonding = 1;
  ble_hs_cfg.sm_mitm = 0;
  ble_hs_cfg.sm_sc = 1;
  ble_hs_cfg.sm_io_cap = BLE_HS_IO_NO_INPUT_OUTPUT;
  ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
  ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
  Serial.printf("BLE: security config bonding=%d sc=%d mitm=%d ioCap=%d ourKeys=0x%x theirKeys=0x%x\n",
                ble_hs_cfg.sm_bonding, ble_hs_cfg.sm_sc, ble_hs_cfg.sm_mitm,
                ble_hs_cfg.sm_io_cap, ble_hs_cfg.sm_our_key_dist, ble_hs_cfg.sm_their_key_dist);
  BLEDevice::setSecurityCallbacks(new ProximitySecurityCallbacks());
  BLEDevice::setDeviceCallbacks(new ProximityDeviceCallbacks());
#elif defined(CONFIG_BLUEDROID_ENABLED)
  BLESecurity *security = new BLESecurity();
  security->setAuthenticationMode(ESP_LE_AUTH_REQ_SC_BOND);
  security->setCapability(ESP_IO_CAP_NONE);
  security->setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  security->setRespEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
#endif
  proximityBleServer = BLEDevice::createServer();
  if (proximityBleServer == nullptr) {
    Serial.println("BLE ERROR: server creation failed.");
    return;
  }
  proximityBleServer->setCallbacks(new ProximityServerCallbacks());
  BLEService *service = proximityBleServer->createService(PROXIMITY_SERVICE_UUID);
  // Encryption is required for read and write. The phone therefore bonds and
  // distributes its IRK before the pairing code can be written, so the same
  // phone resolves by rotating RPA later.
  BLECharacteristic *characteristic = service->createCharacteristic(
    PROXIMITY_CHARACTERISTIC_UUID,
    BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE |
    BLECharacteristic::PROPERTY_READ_ENC | BLECharacteristic::PROPERTY_WRITE_ENC);
#if defined(CONFIG_BLUEDROID_ENABLED)
  characteristic->setAccessPermissions(ESP_GATT_PERM_READ_ENCRYPTED | ESP_GATT_PERM_WRITE_ENCRYPTED);
#endif
  characteristic->setCallbacks(new ProximityCharacteristicCallbacks());
  characteristic->setValue("WAITING");
  if (!service->start()) {
    Serial.println("BLE ERROR: pairing service failed to start.");
    return;
  }
  proximityCharacteristic = characteristic;
  proximityAdvertising = BLEDevice::getAdvertising();
  proximityAdvertising->addServiceUUID(service->getUUID());
  proximityAdvertising->setScanResponse(true);
  proximityAdvertising->setMinPreferred(0x06);
  proximityAdvertising->setMaxPreferred(0x12);
  // Start the GATT table now so the service and characteristic are ready
  // before the first advertisement goes out.
  proximityBleServer->start();
  Serial.printf("BLE[%lu ms]: GATT server started=%d\n", (unsigned long)millis(),
                proximityBleServer->isStarted() ? 1 : 0);
  proximityBleReady = true;
  Serial.printf("BLE: proximity radio initialized (service=%s characteristic=%s read+write encrypted-required).\n",
                PROXIMITY_SERVICE_UUID, PROXIMITY_CHARACTERISTIC_UUID);
}

bool proximityBleLinkActive() {
  if (proximityPairLinkConnected) return true;
  return proximityBleServer != nullptr && proximityBleServer->getConnectedCount() > 0;
}

// Stops the door proximity scan while the pairing window is open. An active
// scan shares the controller with the new phone link and takes airtime away
// from GATT service discovery.
void stopProximityScan() {
  if (!proximityBleReady) return;
  BLEScan *scan = BLEDevice::getScan();
  if (scan != nullptr && scan->isScanning()) {
    scan->stop();
    Serial.println("BLE: proximity scan paused for pairing.");
  }
}

void startProximityAdvertising(const char *reason) {
  if (!proximityBleReady || proximityAdvertising == nullptr) return;
  if (!proximityPairingActive) return;
#if defined(CONFIG_NIMBLE_ENABLED)
  if (proximityBleServer != nullptr && proximityBleServer->getConnectedCount() > 0) return;
  // Stop any stale advertising state before a fresh start.
  if (proximityAdvertising->isAdvertising()) {
    proximityAdvertising->stop();
    Serial.printf("BLE[%lu ms]: cleared old advertising state (%s).\n",
                  (unsigned long)millis(), reason);
  }
  bool ok = proximityAdvertising->start();
  if (ok) {
    Serial.printf("BLE[%lu ms]: pairing advertising active (%s).\n",
                  (unsigned long)millis(), reason);
  } else {
    Serial.printf("BLE[%lu ms]: pairing advertising FAILED (%s), active=%d.\n",
                  (unsigned long)millis(), reason,
                  proximityAdvertising->isAdvertising() ? 1 : 0);
  }
#else
  BLEDevice::startAdvertising();
  Serial.printf("BLE: pairing advertising started (%s).\n", reason);
#endif
}

// Starts the bonding/security request from the main loop as soon as a phone
// connects during the pairing window. Runs outside the NimBLE host callback.
void serviceProximityBonding() {
#if defined(CONFIG_NIMBLE_ENABLED)
  if (!proximityBleReady || !proximityPairingActive) return;
  static unsigned long lastAttemptAt = 0;
  unsigned long now = millis();
  if (now - lastAttemptAt < 500UL) return;
  lastAttemptAt = now;

  uint16_t handle = 0xFFFF;
  bool wantBond = false;
  bool securityDone = false;
  lockProximity();
  handle = proximityPairConnHandle;
  wantBond = proximityPairBondRequested;
  securityDone = proximityPairSecurityDone;
  if (securityDone) {
    proximityPairSecurityDone = false;
    proximityPairBondRequested = false;
  }
  unlockProximity();
  if (securityDone) {
    Serial.println("BLE: security complete; bond store now:");
    logProximityBondStore("security-done");
    mergeProximityBondIrks("security-done");
  }
  if (handle == 0xFFFF) return;
  struct ble_gap_conn_desc desc;
  if (ble_gap_conn_find(handle, &desc) != 0) return;
  // Request a stable, fast link once per connection. Do this from the main
  // loop, not from the NimBLE callback, and after the link settles briefly.
  unsigned long connectedAt = 0;
  bool paramsRequested = true;
  lockProximity();
  connectedAt = proximityPairConnectedAt;
  paramsRequested = proximityPairConnParamsRequested;
  if (!paramsRequested && connectedAt != 0 && now - connectedAt >= PROXIMITY_CONN_PARAM_DELAY_MS) {
    proximityPairConnParamsRequested = true;
  }
  unlockProximity();
  if (!paramsRequested && connectedAt != 0 && now - connectedAt >= PROXIMITY_CONN_PARAM_DELAY_MS) {
    Serial.printf("BLE[%lu ms]: conn %u current params interval=%u(%.2fms) latency=%u timeout=%u(%.0fms)\n",
                  now, (unsigned)handle, (unsigned)desc.conn_itvl,
                  desc.conn_itvl * 1.25, (unsigned)desc.conn_latency,
                  (unsigned)desc.supervision_timeout, desc.supervision_timeout * 10.0);
    bool ok = proximityBleServer != nullptr &&
              proximityBleServer->requestConnParams(handle, PROXIMITY_CONN_MIN_INTERVAL,
                                                    PROXIMITY_CONN_MAX_INTERVAL,
                                                    PROXIMITY_CONN_LATENCY,
                                                    PROXIMITY_CONN_TIMEOUT);
    Serial.printf("BLE[%lu ms]: conn %u requested interval=%u-%u (%.1f-%.1fms) latency=%u timeout=%u (%ums) ok=%d\n",
                  now, (unsigned)handle, PROXIMITY_CONN_MIN_INTERVAL,
                  PROXIMITY_CONN_MAX_INTERVAL,
                  PROXIMITY_CONN_MIN_INTERVAL * 1.25,
                  PROXIMITY_CONN_MAX_INTERVAL * 1.25,
                  (unsigned)PROXIMITY_CONN_LATENCY, (unsigned)PROXIMITY_CONN_TIMEOUT,
                  (unsigned)PROXIMITY_CONN_TIMEOUT * 10u, ok ? 1 : 0);
  }
  if (desc.sec_state.encrypted && desc.sec_state.bonded) {
    if (wantBond) {
      lockProximity();
      proximityPairBondRequested = false;
      unlockProximity();
      Serial.printf("BLE: link conn %u is encrypted (bonded=%d authenticated=%d keySize=%u).\n",
                    (unsigned)handle, desc.sec_state.bonded,
                    desc.sec_state.authenticated, (unsigned)desc.sec_state.key_size);
    }
    return;
  }
  if (!wantBond) return;
  int rc = ble_gap_security_initiate(handle);
  if (proximityPairLastSecurityLogAt == 0 || now - proximityPairLastSecurityLogAt >= 1000UL) {
    proximityPairLastSecurityLogAt = now;
    if (rc == 0 || rc == BLE_HS_EALREADY) {
      Serial.printf("BLE: security/pairing request on conn %u (rc=%d).\n", (unsigned)handle, rc);
    } else {
      Serial.printf("BLE: security/pairing request FAILED on conn %u (rc=%d).\n", (unsigned)handle, rc);
    }
  }
#endif
}

// Keeps the pairing window reliable: retries advertising if the first start
// failed (for example while the scanner was still running) and stops stray
// advertising that can restart after a failed connection.
void serviceProximityPairing() {
#if defined(CONFIG_NIMBLE_ENABLED)
  static unsigned long lastCheck = 0;
  if (!proximityBleReady || proximityAdvertising == nullptr) return;
  unsigned long now = millis();
  if (now - lastCheck < 250UL) return;
  lastCheck = now;
  if (!proximityPairingActive) {
    if (proximityAdvertising->isAdvertising()) {
      proximityAdvertising->stop();
      Serial.println("BLE: stray pairing advertising stopped (window closed).");
    }
    return;
  }
  stopProximityScan();
  if (proximityBleLinkActive()) return;
  if (!proximityAdvertising->isAdvertising()) {
    startProximityAdvertising("retry");
  }
#endif
}

void startProximityPairingMode(const String &pairCode) {
  setupProximityBle();
  if (!proximityBleReady) {
    Serial.println("BLE ERROR: pairing window not opened; radio is not ready.");
    return;
  }
  lockProximity();
  proximityPairDetected = false;
  proximityPairAddress = "";
  proximityPairIrk = "";
  proximityPairDetectedAt = 0;
  proximityPeerAddress = "";
  proximityPairReply = "WAITING";
  proximityPairCode = pairCode;
  proximityPairBondRequested = false;
  proximityPairConnHandle = 0xFFFF;
  proximityPairLinkConnected = false;
  proximityPairSecurityDone = false;
  proximityPairLastSecurityLogAt = 0;
  proximityPairConnParamsRequested = false;
  proximityPairConnectedAt = 0;
  proximityPairingActive = true;
  unlockProximity();
  if (proximityCharacteristic) proximityCharacteristic->setValue("WAITING");
  stopProximityScan();
  startProximityAdvertising("window-start");
  Serial.printf("BLE[%lu ms]: pairing window open (%s), %lu s.\n", (unsigned long)millis(), pairCode.length() ? "code required" : "connect only", (unsigned long)PROXIMITY_PAIR_WINDOW_SECONDS);
}

void stopProximityPairingMode() {
  lockProximity();
  proximityPairingActive = false;
  proximityPairCode = "";
  proximityPeerAddress = "";
  proximityPairBondRequested = false;
  proximityPairLinkConnected = false;
  proximityPairSecurityDone = false;
  proximityPairConnParamsRequested = false;
  proximityPairConnectedAt = 0;
  proximityPairReply = "WAITING";
  unlockProximity();
  if (proximityBleReady) {
#if defined(CONFIG_NIMBLE_ENABLED)
    if (proximityAdvertising != nullptr) proximityAdvertising->stop();
#else
    BLEDevice::stopAdvertising();
#endif
  }
  Serial.println("BLE: pairing advertising stopped.");
}

bool proximityIdActive(const char *id) {
  if (id == nullptr || id[0] == '\0') return false;
  lockProximity();
  // The server heartbeat policy is the only allow-list. A bond-only peer or a
  // legacy local entry must not unlock after the server deletes it.
  bool allowed = csvHasFixed(activeProximityIds, id) && !csvHasFixed(disabledProximityIds, id);
  unlockProximity();
  return allowed;
}

String proximityDisplayName(const String &id) {
  String name = credentialName("prox", id);
  if (name.length() > 0) return name;
  return "Bluetooth Proximity";
}

bool formatCompactBleAddress(BLEAddress &address, char out[PROXIMITY_ID_BUF]) {
  uint8_t *raw = address.getNative();
  if (raw == nullptr) return false;
#if defined(CONFIG_NIMBLE_ENABLED)
  snprintf(out, PROXIMITY_ID_BUF, "%02X%02X%02X%02X%02X%02X",
           raw[5], raw[4], raw[3], raw[2], raw[1], raw[0]);
#else
  snprintf(out, PROXIMITY_ID_BUF, "%02X%02X%02X%02X%02X%02X",
           raw[0], raw[1], raw[2], raw[3], raw[4], raw[5]);
#endif
  return strlen(out) == PROXIMITY_ID_CHARS;
}

struct ProximitySample {
  char id[PROXIMITY_ID_BUF];
  int samples[PROXIMITY_RSSI_SAMPLES];
  int count = 0;
  int next = 0;
  int streak = 0;
  bool near = false;
  unsigned long lastNearAt = 0;
  unsigned long lastSeen = 0;
  // Per-phone cooldown: one phone never blocks another phone.
  unsigned long cooldownUntil = 0;
  unsigned long unlockedAt = 0;
};
ProximitySample proximitySamples[PROXIMITY_MAX_TRACKED];

// A phone that leaves range clears its presence latch and RSSI history, but
// keeps its own cooldown. A short drop-out (for example an RSSI dip or a scan
// pause) must not reset the latch and cause another unlock/lock cycle, and a
// re-entry inside the cooldown must wait for the cooldown to end.
void clearProximityPresence(int slot, const char *reason) {
  if (slot < 0 || slot >= PROXIMITY_MAX_TRACKED) return;
  ProximitySample &sample = proximitySamples[slot];
  bool wasNear = sample.near;
  sample.near = false;
  sample.lastNearAt = 0;
  sample.count = 0;
  sample.next = 0;
  sample.streak = 0;
  if (wasNear && sample.id[0] != '\0') {
    unsigned long now = millis();
    unsigned long remaining = 0;
    if (sample.unlockedAt != 0 && now - sample.unlockedAt < proximityCooldownMs) {
      remaining = proximityCooldownMs - (now - sample.unlockedAt);
    }
    Serial.printf("PROXIMITY: %s left range (%s) - cooldown remaining %lu ms\n",
                  sample.id, reason, remaining);
  }
}

// Short-lived caches for resolved RPA -> canonical peer. Fixed storage keeps
// the scan callback free of heap allocations.
struct ProximityResolveCache {
  char observed[PROXIMITY_ID_BUF];
  char canonical[PROXIMITY_ID_BUF];
  unsigned long expiresAt;
};
ProximityResolveCache proximityResolveCache[PROXIMITY_RESOLVE_CACHE_SIZE];

struct ProximityNegativeCache {
  char observed[PROXIMITY_ID_BUF];
  unsigned long expiresAt;
};
ProximityNegativeCache proximityNegativeCache[PROXIMITY_NEGATIVE_CACHE_SIZE];

void clearProximityResolveCache() {
  lockProximity();
  memset(proximityResolveCache, 0, sizeof(proximityResolveCache));
  memset(proximityNegativeCache, 0, sizeof(proximityNegativeCache));
  unlockProximity();
}

unsigned long proximityRejectLogAt = 0;
char proximityRejectLast[PROXIMITY_ID_BUF] = {0};

void logProximityReject(const char *observed, const char *reason) {
  unsigned long now = millis();
  if (observed != nullptr && strcmp(observed, proximityRejectLast) == 0 &&
      proximityRejectLogAt != 0 && now - proximityRejectLogAt < 5000UL) return;
  if (proximityRejectLogAt != 0 && now - proximityRejectLogAt < 1000UL) return;
  proximityRejectLogAt = now;
  if (observed != nullptr) {
    strncpy(proximityRejectLast, observed, PROXIMITY_ID_BUF - 1);
    proximityRejectLast[PROXIMITY_ID_BUF - 1] = '\0';
  }
  Serial.printf("PROXIMITY: rejected %s - %s\n", observed != nullptr ? observed : "?", reason);
}

void popProximityUnlockLocked() {
  if (proximityUnlockCount <= 0) return;
  proximityUnlockHead = (proximityUnlockHead + 1) % PROXIMITY_UNLOCK_QUEUE_SIZE;
  proximityUnlockCount--;
  if (proximityUnlockCount == 0) {
    proximityUnlockHead = 0;
    proximityUnlockTail = 0;
  }
}

bool enqueueProximityUnlock(const char *id) {
  if (id == nullptr || id[0] == '\0') return false;
  bool duplicate = false;
  bool queued = false;
  bool full = false;
  lockProximity();
  for (int i = 0; i < proximityUnlockCount; i++) {
    int index = (proximityUnlockHead + i) % PROXIMITY_UNLOCK_QUEUE_SIZE;
    if (strcmp(proximityUnlockQueue[index], id) == 0) { duplicate = true; break; }
  }
  if (!duplicate) {
    if (proximityUnlockCount < PROXIMITY_UNLOCK_QUEUE_SIZE) {
      strncpy(proximityUnlockQueue[proximityUnlockTail], id, PROXIMITY_ID_BUF - 1);
      proximityUnlockQueue[proximityUnlockTail][PROXIMITY_ID_BUF - 1] = '\0';
      proximityUnlockTail = (proximityUnlockTail + 1) % PROXIMITY_UNLOCK_QUEUE_SIZE;
      proximityUnlockCount++;
      queued = true;
    } else {
      full = true;
    }
  }
  unlockProximity();
  if (full) Serial.printf("PROXIMITY: unlock queue full; dropping request for %s\n", id);
  return queued;
}

void noteProximitySample(const char *id, int rssi) {
  if (id == nullptr || id[0] == '\0') return;
  unsigned long now = millis();
  int slot = -1;
  for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
    if (strcmp(proximitySamples[i].id, id) == 0) { slot = i; break; }
    if (slot < 0 && proximitySamples[i].id[0] == '\0') slot = i;
  }
  if (slot < 0) {
    // Reuse the oldest entry when the table is full.
    unsigned long oldest = (unsigned long)-1;
    for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
      if (proximitySamples[i].lastSeen < oldest) {
        oldest = proximitySamples[i].lastSeen;
        slot = i;
      }
    }
  }
  ProximitySample &sample = proximitySamples[slot];
  if (strcmp(sample.id, id) != 0) {
    memset(&sample, 0, sizeof(sample));
    strncpy(sample.id, id, PROXIMITY_ID_BUF - 1);
    sample.id[PROXIMITY_ID_BUF - 1] = '\0';
  }
  // A long gap while still latched near means the phone left range. The
  // cooldown stays as it is; only the presence latch and samples reset.
  if (sample.near && now - sample.lastSeen >= PROXIMITY_OUT_OF_RANGE_MS) {
    clearProximityPresence(slot, "gap");
  }
  sample.samples[sample.next] = rssi;
  sample.next = (sample.next + 1) % PROXIMITY_RSSI_SAMPLES;
  if (sample.count < PROXIMITY_RSSI_SAMPLES) sample.count++;
  sample.lastSeen = now;

  int total = 0;
  for (int i = 0; i < sample.count; i++) total += sample.samples[i];
  int average = total / sample.count;

  int threshold = proximityRssiThreshold;
  unsigned long cooldown = proximityCooldownMs;
  if (average < threshold) {
    sample.streak = 0;
    if (sample.near && now - sample.lastNearAt >= PROXIMITY_OUT_OF_RANGE_MS) {
      clearProximityPresence(slot, "weak");
    } else if (!sample.near) {
      // Drop old weak samples so the next approach reacts to fresh signal
      // instead of waiting for a full window of old readings to age out.
      sample.count = 0;
      sample.next = 0;
    }
    return;
  }
  sample.lastNearAt = now;
  // Already present: stay latched until the phone leaves range. This is what
  // prevents repeated unlock/lock cycles while the phone stays nearby.
  if (sample.near) return;
  sample.streak++;
  if (sample.streak < PROXIMITY_RSSI_CONFIRM) return;
  // Re-entry inside the cooldown does not trigger. Keep watching: if the phone
  // stays in range, it triggers once when the cooldown ends. The live setting
  // is used so a changed website cooldown takes effect without a reboot.
  if (sample.unlockedAt != 0 && now - sample.unlockedAt < cooldown) {
    Serial.printf("PROXIMITY: %s in range but in cooldown (%lu/%lu ms)\n",
                  id, now - sample.unlockedAt, cooldown);
    return;
  }

  sample.near = true;
  sample.unlockedAt = now;
  sample.cooldownUntil = now + cooldown;
  sample.count = 0;
  sample.next = 0;
  sample.streak = 0;
  if (enqueueProximityUnlock(id)) {
    Serial.printf("PROXIMITY: %s filtered RSSI %d >= %d dBm - queued unlock (cooldown %lu ms)\n",
                  id, average, threshold, cooldown);
  } else {
    Serial.printf("PROXIMITY: %s filtered RSSI %d >= %d dBm - already queued\n",
                  id, average, threshold);
  }
}

// Checks every stored IRK, in both byte orders, regardless of whether the peer
// has an activeProximity entry. Prefers a matching peer that is already active.
bool proximityIrkLookupLocked(const char *observed, char *canonical) {
  if (observed == nullptr || canonical == nullptr) return false;
  if (strlen(observed) != PROXIMITY_ID_CHARS) return false;
  int bestIndex = -1;
  int bestRank = -1;
  for (int i = 0; i < proximityPeerCount; i++) {
    if (!proximityPeers[i].hasIrk) continue;
    if (!rpaMatchesIrkBytes(observed, proximityPeers[i].irk)) continue;
    int rank = 1; // bonded peer, not named by the cloud policy yet
    if (csvHasFixed(activeProximityIds, proximityPeers[i].id) ||
        csvHasFixed(proximityLocalPendingIds, proximityPeers[i].id)) {
      rank = 3; // active or freshly paired locally
    } else if (csvHasFixed(disabledProximityIds, proximityPeers[i].id)) {
      rank = 2; // disabled: still resolve so it is refused as a known phone
    }
    if (rank > bestRank) {
      bestIndex = i;
      bestRank = rank;
      if (rank == 3) break;
    }
  }
  if (bestIndex < 0) return false;
  strncpy(canonical, proximityPeers[bestIndex].id, PROXIMITY_ID_BUF - 1);
  canonical[PROXIMITY_ID_BUF - 1] = '\0';
  return true;
}

bool resolveProximityAddress(const char *observed, char *canonical) {
  if (observed == nullptr || observed[0] == '\0' || canonical == nullptr) return false;
  unsigned long now = millis();
  for (int i = 0; i < PROXIMITY_RESOLVE_CACHE_SIZE; i++) {
    if (proximityResolveCache[i].observed[0] != '\0' &&
        strcmp(proximityResolveCache[i].observed, observed) == 0 &&
        now < proximityResolveCache[i].expiresAt) {
      strncpy(canonical, proximityResolveCache[i].canonical, PROXIMITY_ID_BUF - 1);
      canonical[PROXIMITY_ID_BUF - 1] = '\0';
      return true;
    }
  }
  for (int i = 0; i < PROXIMITY_NEGATIVE_CACHE_SIZE; i++) {
    if (proximityNegativeCache[i].observed[0] != '\0' &&
        strcmp(proximityNegativeCache[i].observed, observed) == 0 &&
        now < proximityNegativeCache[i].expiresAt) return false;
  }

  bool found = false;
  lockProximity();
  for (int i = 0; i < proximityPeerCount; i++) {
    if (strcmp(proximityPeers[i].id, observed) == 0) {
      strncpy(canonical, proximityPeers[i].id, PROXIMITY_ID_BUF - 1);
      canonical[PROXIMITY_ID_BUF - 1] = '\0';
      found = true;
      break;
    }
  }
  if (!found && csvHasFixed(activeProximityIds, observed)) {
    strncpy(canonical, observed, PROXIMITY_ID_BUF - 1);
    canonical[PROXIMITY_ID_BUF - 1] = '\0';
    found = true;
  }
  if (!found) found = proximityIrkLookupLocked(observed, canonical);
  unlockProximity();

  if (!found && strlen(observed) == PROXIMITY_ID_CHARS) {
    // Fallback for a new bond or a missed periodic merge. Never read the bond
    // store from the BLE host callback: ask the main loop to merge it, then
    // this RPA resolves on its next advertisement.
    static unsigned long lastOnDemandBondSyncAt = 0;
    unsigned long nowBond = millis();
    if (lastOnDemandBondSyncAt == 0 || nowBond - lastOnDemandBondSyncAt >= 5000UL) {
      lastOnDemandBondSyncAt = nowBond;
      proximityBondMergeRequested = true;
    }
  }

  if (found) {
    if (strcmp(canonical, observed) != 0) {
      Serial.printf("PROXIMITY: resolved rotating RPA %s -> %s\n", observed, canonical);
    }
    int slot = 0;
    unsigned long oldest = (unsigned long)-1;
    for (int i = 0; i < PROXIMITY_RESOLVE_CACHE_SIZE; i++) {
      if (proximityResolveCache[i].observed[0] == '\0' ||
          now >= proximityResolveCache[i].expiresAt) {
        slot = i;
        break;
      }
      if (proximityResolveCache[i].expiresAt < oldest) {
        oldest = proximityResolveCache[i].expiresAt;
        slot = i;
      }
    }
    strncpy(proximityResolveCache[slot].observed, observed, PROXIMITY_ID_BUF - 1);
    proximityResolveCache[slot].observed[PROXIMITY_ID_BUF - 1] = '\0';
    strncpy(proximityResolveCache[slot].canonical, canonical, PROXIMITY_ID_BUF - 1);
    proximityResolveCache[slot].canonical[PROXIMITY_ID_BUF - 1] = '\0';
    proximityResolveCache[slot].expiresAt = now + PROXIMITY_RESOLVE_CACHE_MS;
  } else {
    int slot = 0;
    unsigned long oldest = (unsigned long)-1;
    for (int i = 0; i < PROXIMITY_NEGATIVE_CACHE_SIZE; i++) {
      if (proximityNegativeCache[i].observed[0] == '\0' ||
          now >= proximityNegativeCache[i].expiresAt) {
        slot = i;
        break;
      }
      if (proximityNegativeCache[i].expiresAt < oldest) {
        oldest = proximityNegativeCache[i].expiresAt;
        slot = i;
      }
    }
    strncpy(proximityNegativeCache[slot].observed, observed, PROXIMITY_ID_BUF - 1);
    proximityNegativeCache[slot].observed[PROXIMITY_ID_BUF - 1] = '\0';
    proximityNegativeCache[slot].expiresAt = now + PROXIMITY_RESOLVE_NEGATIVE_MS;
  }
  return found;
}

class ProximityScanCallbacks : public BLEAdvertisedDeviceCallbacks {
  void onResult(BLEAdvertisedDevice device) override {
    if (!proximityBleReady || proximityPairingActive || proximityScanPauseRequested) return;
    BLEAddress address = device.getAddress();
    char observed[PROXIMITY_ID_BUF];
    if (!formatCompactBleAddress(address, observed)) return;
    char canonical[PROXIMITY_ID_BUF];
    if (!resolveProximityAddress(observed, canonical)) {
      int peerCount = 0;
      int irkCount = 0;
      lockProximity();
      peerCount = proximityPeerCount;
      for (int i = 0; i < proximityPeerCount; i++) {
        if (proximityPeers[i].hasIrk) irkCount++;
      }
      unlockProximity();
      char reason[72];
      snprintf(reason, sizeof(reason),
               "no matching peer or IRK (peers=%d irks=%d topBits=%d)",
               peerCount, irkCount, (int)((hexNibble(observed[0]) << 4 | hexNibble(observed[1])) >> 6));
      logProximityReject(observed, reason);
      return;
    }
    // A disabled phone still resolves to its known identity, but only an
    // active credential may trigger the door.
    if (!proximityIdActive(canonical)) {
      logProximityReject(observed, "resolved but not active");
      return;
    }
    noteProximitySample(canonical, device.getRSSI());
  }
};

void proximityBleTask(void *parameter) {
  (void)parameter;
  BLEScan *scan = BLEDevice::getScan();
  scan->setAdvertisedDeviceCallbacks(new ProximityScanCallbacks(), true);
  scan->setActiveScan(false);
  scan->setInterval(100);
  scan->setWindow(80);
  unsigned long scanStartedAt = 0;
  bool wasPaused = false;
  for (;;) {
    if (proximityPairingActive || proximityScanPauseRequested) {
      if (scan->isScanning()) {
        scan->stop();
        scan->clearResults();
      }
      proximityScanPaused = true;
      wasPaused = true;
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }
    proximityScanPaused = false;
    if (!scan->isScanning()) {
      scan->clearResults();
      if (!scan->start(0, nullptr, false)) {
        vTaskDelay(pdMS_TO_TICKS(500));
      } else {
        scanStartedAt = millis();
      }
    }
    unsigned long now = millis();
    if (wasPaused) {
      // A scan pause (for example during a TLS handshake) is not the phone
      // leaving range. Reset the seen time so the gap does not clear presence.
      wasPaused = false;
      for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
        if (proximitySamples[i].id[0] != '\0') proximitySamples[i].lastSeen = now;
      }
    }
    // Restart the scan periodically. NimBLE keeps one result object per unique
    // advertiser for the whole scan, and rotating phone addresses would grow
    // that table without bound.
    if (scanStartedAt != 0 && now - scanStartedAt >= PROXIMITY_SCAN_RESTART_MS) {
      if (scan->isScanning()) scan->stop();
      scan->clearResults();
      if (scan->start(0, nullptr, false)) scanStartedAt = millis();
      else scanStartedAt = 0;
      now = millis();
    }
    for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
      if (proximitySamples[i].id[0] == '\0') continue;
      // No advertisement at all for a short gap also means the phone left.
      if (proximitySamples[i].near &&
          now - proximitySamples[i].lastSeen >= PROXIMITY_OUT_OF_RANGE_MS) {
        clearProximityPresence(i, "absent");
      }
      // Keep the entry (and its cooldown) until the cooldown is over. Wiping
      // the slot earlier reset the cooldown and let a quick return unlock too
      // soon. Only id + RSSI are cleared once both timers are finished.
      bool cooldownDone = proximitySamples[i].unlockedAt == 0 ||
        now - proximitySamples[i].unlockedAt >= proximityCooldownMs;
      if (!proximitySamples[i].near && cooldownDone &&
          now - proximitySamples[i].lastSeen > PROXIMITY_FORGET_MS) {
        memset(&proximitySamples[i], 0, sizeof(ProximitySample));
      }
    }
    vTaskDelay(pdMS_TO_TICKS(PROXIMITY_SCAN_REST_MS));
  }
}

// Runs on the main loop (core 1). The BLE task only queues a peer ID, so the
// relay and display are always driven from the same place as every other unlock.
void serviceProximityUnlock() {
  for (;;) {
    char id[PROXIMITY_ID_BUF];
    bool pending = false;
    if (proximityMutex) xSemaphoreTake(proximityMutex, portMAX_DELAY);
    if (proximityUnlockCount > 0) {
      pending = true;
      strncpy(id, proximityUnlockQueue[proximityUnlockHead], PROXIMITY_ID_BUF - 1);
      id[PROXIMITY_ID_BUF - 1] = '\0';
    }
    if (proximityMutex) xSemaphoreGive(proximityMutex);
    if (!pending) return;

    if (!proximityIdActive(id)) {
      lockProximity();
      popProximityUnlockLocked();
      unlockProximity();
      continue;
    }
    // Keep the request queued while the relay, Party Mode, enrollment or the
    // post-enrollment cooldown is busy. Another phone stays in the queue.
    if (doorUnlocked || relayOn || partyMode || remoteEnrollActive()) return;
    if (millis() < remoteEnrollCooldownUntil) return;

    lockProximity();
    // Drop any other queued proximity requests. A phone that arrived while the
    // door was already open must not unlock it again right after it re-locks.
    proximityUnlockHead = 0;
    proximityUnlockTail = 0;
    proximityUnlockCount = 0;
    unlockProximity();
    Serial.printf("PROXIMITY: active phone %s in range - unlocking door.\n", id);
    queueLocalAccessEvent("proximity", String(id), true);
    granted(proximityDisplayName(String(id)));
    return;
  }
}

// ---------------- Cloud-initiated RFID / fingerprint enrollment ----------------
// The flow is a small state machine driven from loop(), so heartbeats, the
// joystick and relay auto-lock are never blocked for the whole enrollment.
void rejectRemoteEnrollment(const String &commandId, const String &nonce,
                            const String &commandType, uint64_t expiresAtMs,
                            const String &errorCode) {
  remoteEnrollCooldownUntil = millis() + 5000UL;
  queueRemoteAck(commandId, nonce, false, errorCode, 0, expiresAtMs, commandType);
  rgbRed();
  deniedBeep();
  homeRestoreAt = millis() + 2000UL;
  drawEnrollScreen("ENROLL FAILED", errorCode.indexOf("timeout") >= 0 ? "TIMEOUT" : "TRY AGAIN");
  Serial.printf("REMOTE ENROLL: rejected (%s)\n", errorCode.c_str());
}

void completeRemoteEnrollment(const String &uid, int sensorTemplateId,
                              const String &bleAddress = "", const String &irk = "") {
  remoteEnrollCooldownUntil = millis() + 5000UL;
  String commandId = remoteEnroll.commandId;
  String nonce = remoteEnroll.deliveryNonce;
  String commandType = remoteEnroll.commandType;
  uint64_t expiresAtMs = remoteEnroll.expiresAtMs;
  String enrollLabel = remoteEnroll.label;

  remoteEnrollPhase = RE_IDLE;
  remoteEnroll = RemoteEnrollJob();

  queueRemoteAck(commandId, nonce, true, "", 0, expiresAtMs,
                 commandType, uid, sensorTemplateId, bleAddress, irk);
  rgbGreen();
  successBeep();
  homeRestoreAt = millis() + 1500UL;
  if (commandType == "enroll-rfid") {
    rememberCredentialName("rfid", uid, enrollLabel);
    drawEnrollScreen("ENROLLED!", cardDisplayName(uid).c_str());
    Serial.printf("REMOTE ENROLL: RFID saved %s\n", uid.c_str());
  } else if (commandType == "enroll-proximity") {
    // Make the freshly paired phone usable at once; the next policy beat also
    // includes it from the website row that the pairing link just created.
    // Do not bypass the server allow-list. The heartbeat acknowledgement saves
    // the phone and its IRK on the server, and the next policy beat adds it.
    String peerId = normalizeBleId(bleAddress);
    lockProximity();
    if (peerId.length() >= 4) {
      String cleanIrk = normalizeIrkHex(irk);
      uint8_t irkBytes[16];
      bool hasIrk = cleanIrk.length() == 32 && irkHexToBytes(cleanIrk, irkBytes);
      if (upsertProximityPeerFixedLocked(peerId.c_str(), hasIrk ? irkBytes : nullptr, false)) {
        saveProximityPeersNvsLocked();
      }
    }
    unlockProximity();
    clearProximityResolveCache();
    rememberCredentialName("prox", bleAddress, enrollLabel);
    drawEnrollScreen("PAIRED!", bleAddress.c_str());
    Serial.printf("REMOTE ENROLL: Bluetooth phone paired %s\n", bleAddress.c_str());
  } else {
    addFingerprintInventory(sensorTemplateId);
    rememberCredentialName("fp", String(sensorTemplateId), enrollLabel);
    drawEnrollScreen("ENROLLED!", fingerDisplayName(sensorTemplateId).c_str());
    Serial.printf("REMOTE ENROLL: fingerprint saved ID %d\n", sensorTemplateId);
  }
  page = HOME;
}

void failRemoteEnrollment(const String &errorCode) {
  if (!remoteEnrollActive()) return;
  if (remoteEnroll.commandType == "enroll-proximity") stopProximityPairingMode();
  remoteEnrollCooldownUntil = millis() + 5000UL;
  String commandId = remoteEnroll.commandId;
  String nonce = remoteEnroll.deliveryNonce;
  String commandType = remoteEnroll.commandType;
  uint64_t expiresAtMs = remoteEnroll.expiresAtMs;

  remoteEnrollPhase = RE_IDLE;
  remoteEnroll = RemoteEnrollJob();

  queueRemoteAck(commandId, nonce, false, errorCode, 0, expiresAtMs, commandType);
  rgbRed();
  deniedBeep();
  homeRestoreAt = millis() + 2000UL;
  drawEnrollScreen("ENROLL FAILED", errorCode.indexOf("timeout") >= 0 ? "TIMEOUT" : "TRY AGAIN");
  Serial.printf("REMOTE ENROLL: failed (%s)\n", errorCode.c_str());
  page = HOME;
}

// Leaves enrollment mode at once when the website closes or cancels the
// dialog. Nothing was stored, and the server already owns the command state, so
// no acknowledgement is sent and standby returns immediately.
void cancelRemoteEnrollment() {
  if (!remoteEnrollActive()) return;
  if (remoteEnroll.commandType == "enroll-proximity") stopProximityPairingMode();
  remoteEnrollCooldownUntil = millis() + 3000UL;
  remoteEnrollPhase = RE_IDLE;
  remoteEnroll = RemoteEnrollJob();
  taskCancelled = true;
  homeRestoreAt = 0;
  page = HOME;
  grantBannerActive = false;
  showAccessWaiting();
  Serial.println("REMOTE ENROLL: cancelled by website.");
}

void startRemoteEnrollment(const String &commandId, const String &nonce,
                           const String &commandType, const String &label,
                           uint64_t expiresAtMs, const String &pairingCode) {
  int templateId = 0;

  if (commandType == "enroll-fingerprint") {
    if (!fpReady) {
      rejectRemoteEnrollment(commandId, nonce, commandType, expiresAtMs, "fingerprint-sensor-unavailable");
      return;
    }
    templateId = nextFingerprintID();
    if (templateId > MAX_FINGERPRINT_ID) {
      rejectRemoteEnrollment(commandId, nonce, commandType, expiresAtMs, "storage-full");
      return;
    }
  } else if (commandType == "enroll-rfid") {
    if (cardCount() >= MAX_CARDS) {
      rejectRemoteEnrollment(commandId, nonce, commandType, expiresAtMs, "storage-full");
      return;
    }
  } else if (commandType != "enroll-proximity") {
    rejectRemoteEnrollment(commandId, nonce, commandType, expiresAtMs, "unsupported-command");
    return;
  }

  remoteEnroll.commandId = commandId;
  remoteEnroll.deliveryNonce = nonce;
  remoteEnroll.commandType = commandType;
  remoteEnroll.label = label;
  remoteEnroll.expiresAtMs = expiresAtMs;
  remoteEnroll.templateId = templateId;
  remoteEnroll.startedAt = millis();
  remoteEnroll.phaseAt = millis();
  remoteEnroll.lastKeepaliveAt = millis();
  taskCancelled = false;
  page = HOME;
  rgbBlue();

  if (commandType == "enroll-rfid") {
    remoteEnrollPhase = RE_RFID;
    drawEnrollScreen("ENROLL MODE", "TAP CARD", true, false);
    Serial.println("REMOTE ENROLL: waiting for RFID card.");
  } else if (commandType == "enroll-proximity") {
    remoteEnrollPhase = RE_PROXIMITY;
    startProximityPairingMode(pairingCode);
    drawEnrollScreen("PAIRING MODE", "CONNECT PHONE", true, true);
    Serial.printf("REMOTE ENROLL: BLE pairing window open (%lu s).\n", (unsigned long)PROXIMITY_PAIR_WINDOW_SECONDS);
  } else {
    remoteEnrollPhase = RE_FP_FIRST;
    drawEnrollScreen("ENROLL MODE", "PLACE FINGER", true, true);
    Serial.printf("REMOTE ENROLL: fingerprint slot %d, waiting for finger.\n", templateId);
  }
}

void serviceRemoteEnrollment() {
  if (!remoteEnrollActive()) return;

  unsigned long now = millis();
  uint64_t nowMs = (uint64_t)time(nullptr) * 1000ULL;

  bool isProximityEnroll = (remoteEnroll.commandType == "enroll-proximity");
  unsigned long timeoutMs = isProximityEnroll
    ? PROXIMITY_PAIR_WINDOW_MS
    : ENROLL_TIMEOUT_MS;
  bool timeExpired = (now - remoteEnroll.startedAt >= timeoutMs) ||
      (remoteEnroll.expiresAtMs > 0 && nowMs > 0 && nowMs >= remoteEnroll.expiresAtMs);
  // A proximity pairing that already received the browser write is allowed to
  // finish its bond wait even if the advertising window has just closed.
  if (!isProximityEnroll && timeExpired) {
    failRemoteEnrollment("enrollment-timeout");
    return;
  }

  // Keep the dashboard's "online" state alive while nobody is at the keypad.
  // During the BLE pairing window, pause these beats while a phone is connected
  // and slow them down otherwise. HTTPS/TLS on core 0 competes with the NimBLE
  // host task for the same radio and CPU; a beat in flight during Web Bluetooth
  // GATT discovery can drop the new connection before the browser writes the
  // pairing code.
  bool blePairingLinkBusy = isProximityEnroll && proximityBleLinkActive();
  unsigned long keepaliveMs = isProximityEnroll ? PROXIMITY_PAIR_KEEPALIVE_MS : ENROLL_KEEPALIVE_MS;
  if (!blePairingLinkBusy && now - remoteEnroll.lastKeepaliveAt >= keepaliveMs) {
    remoteEnroll.lastKeepaliveAt = now;
    lastHeartbeatAttempt = now;
    lastSupabaseHeartbeat = now;
    sendSupabaseHeartbeat();
    now = millis();
  }

  if (isProximityEnroll) {
    bool detected = false;
    String address = "";
    unsigned long detectedAt = 0;
    lockProximity();
    if (proximityPairDetected) {
      detected = true;
      address = proximityPairAddress;
      detectedAt = proximityPairDetectedAt;
    }
    unlockProximity();
    if (!detected) {
      if (timeExpired) failRemoteEnrollment("enrollment-timeout");
      return;
    }

    // The write can arrive before SMP bonding finishes. Wait for the bond
    // record so the phone's IRK is captured; if the phone refuses bonding,
    // pair anyway with the observed address as the fallback identity.
    // Poll the NimBLE bond store at most every 250 ms, not on every loop pass:
    // each read goes through NVS/flash and must not stall the host task.
    unsigned long pollNow = millis();
    if (!remoteEnroll.bondFound &&
        (remoteEnroll.lastBondPollAt == 0 || pollNow - remoteEnroll.lastBondPollAt >= 250UL)) {
      remoteEnroll.lastBondPollAt = pollNow;
      String pollCanonical = "";
      String pollIrk = "";
      if (readBondDetails(address, pollCanonical, pollIrk)) {
        remoteEnroll.bondFound = true;
        remoteEnroll.bondCanonical = pollCanonical;
        remoteEnroll.bondIrk = pollIrk;
        Serial.printf("BLE: bond found for %s -> %s irk=%s\n",
                      address.c_str(), pollCanonical.c_str(),
                      pollIrk.length() == 32 ? "yes" : "no");
      }
    }
    String canonical = address;
    String irk = "";
    if (remoteEnroll.bondFound) {
      if (normalizeBleId(remoteEnroll.bondCanonical).length() == 12) canonical = remoteEnroll.bondCanonical;
      if (remoteEnroll.bondIrk.length() == 32) irk = remoteEnroll.bondIrk;
    }
    unsigned long waited = (detectedAt > 0 && millis() >= detectedAt) ? millis() - detectedAt : 0;
    // Keep the link and the OK reply alive for a moment so the browser can read
    // the response before the firmware stops pairing and sends the ACK.
    if (detectedAt == 0 || waited < PROXIMITY_RESPONSE_GRACE_MS) return;
    if (!remoteEnroll.bondFound && detectedAt > 0 && waited < PROXIMITY_BOND_WAIT_MS) {
      return;
    }
    if (remoteEnroll.bondFound && irk.length() != 32) {
      Serial.printf("BLE: bond found without IRK for %s (static address phone).\n",
                    normalizeBleId(canonical).c_str());
    }
    if (irk.length() == 32) {
      lockProximity();
      proximityPairIrk = irk;
      unlockProximity();
      Serial.printf("BLE: pairing captured IRK for %s\n", normalizeBleId(canonical).c_str());
    } else if (!remoteEnroll.bondFound) {
      Serial.printf("BLE: no bond/IRK after %lu ms; pairing uses address %s.\n",
                    waited, normalizeBleId(canonical).c_str());
    }
    stopProximityPairingMode();
    upsertProximityPeer(canonical, irk, true);
    Serial.printf("BLE: enrollment saved peer=%s irk=%s\n",
                  normalizeBleId(canonical).c_str(), irk.length() == 32 ? "yes" : "no");
    logProximityPeerTable("after-pair");
    completeRemoteEnrollment("", 0, canonical, irk);
    return;
  }

  if (remoteEnroll.commandType == "enroll-rfid") {
    if (!rfid.PICC_IsNewCardPresent()) return;
    if (!rfid.PICC_ReadCardSerial()) return;

    String uid = readUID();
    haltRFID();

    if (cardExists(uid)) {
      failRemoteEnrollment("duplicate-card");
      return;
    }
    if (cardCount() >= MAX_CARDS) {
      failRemoteEnrollment("storage-full");
      return;
    }
    if (!saveCard(uid) || compactUid(cardAt(cardCount() - 1)) != compactUid(uid)) {
      failRemoteEnrollment("storage-write-failed");
      return;
    }
    completeRemoteEnrollment(uid, 0);
    return;
  }

  // The R307S needs a short gap between packets; the local enrollment code
  // uses 40 ms, so the cloud flow must not poll faster than that.
  if (now - remoteEnroll.lastSensorPoll < 40) return;
  remoteEnroll.lastSensorPoll = now;

  switch (remoteEnrollPhase) {
    case RE_FP_FIRST: {
      if (now - remoteEnroll.phaseAt >= FP_FIRST_TIMEOUT_MS) {
        failRemoteEnrollment("fingerprint-timeout");
        return;
      }
      uint8_t r = finger.getImage();
      if (r == FINGERPRINT_NOFINGER) return;
      if (r != FINGERPRINT_OK) {
        failRemoteEnrollment("fingerprint-sensor-error");
        return;
      }
      if (finger.image2Tz(1) != FINGERPRINT_OK) {
        failRemoteEnrollment("fingerprint-capture-failed");
        return;
      }
      // Slot 1 now holds this finger. A high-speed search detects an existing
      // template before the user is asked for a second capture.
      if (finger.fingerFastSearch() == FINGERPRINT_OK) {
        failRemoteEnrollment("duplicate-fingerprint");
        return;
      }
      remoteEnrollPhase = RE_FP_REMOVE;
      remoteEnroll.phaseAt = millis();
      successBeep();
      drawEnrollScreen("LIFT FINGER", nullptr, true, true);
      return;
    }

    case RE_FP_REMOVE: {
      if (now - remoteEnroll.phaseAt >= FP_REMOVE_TIMEOUT_MS) {
        failRemoteEnrollment("fingerprint-remove-timeout");
        return;
      }
      uint8_t r = finger.getImage();
      if (r == FINGERPRINT_NOFINGER) {
        remoteEnrollPhase = RE_FP_SECOND;
        remoteEnroll.phaseAt = millis();
        drawEnrollScreen("PLACE FINGER", "AGAIN", true, true);
      }
      return;
    }

    case RE_FP_SECOND: {
      if (now - remoteEnroll.phaseAt >= FP_SECOND_TIMEOUT_MS) {
        failRemoteEnrollment("fingerprint-timeout");
        return;
      }
      uint8_t r = finger.getImage();
      if (r == FINGERPRINT_NOFINGER) return;
      if (r != FINGERPRINT_OK) {
        failRemoteEnrollment("fingerprint-sensor-error");
        return;
      }
      if (finger.image2Tz(2) != FINGERPRINT_OK) {
        failRemoteEnrollment("fingerprint-capture-failed");
        return;
      }
      if (finger.createModel() != FINGERPRINT_OK) {
        failRemoteEnrollment("fingerprint-mismatch");
        return;
      }
      if (finger.storeModel(remoteEnroll.templateId) != FINGERPRINT_OK) {
        failRemoteEnrollment("fingerprint-store-failed");
        return;
      }
      // Never report success unless the template can be loaded back.
      if (finger.loadModel(remoteEnroll.templateId) != FINGERPRINT_OK) {
        finger.deleteModel(remoteEnroll.templateId);
        failRemoteEnrollment("fingerprint-verify-failed");
        return;
      }
      completeRemoteEnrollment("", remoteEnroll.templateId);
      return;
    }

    default:
      return;
  }
}

// ---------------- Menu actions ----------------
void mainMenuAction(int e) {
  if (e == EV_UP || e == EV_DOWN) { menuPosition = (menuPosition + (e == EV_DOWN ? 1 : 2)) % 3; clickBeep(); String items[3] = {"System Status", "Relay Control", "Admin"}; drawMenuList("MAIN MENU", items, 3, menuPosition); }
  else if (e == EV_PRESS) {
    clickBeep();
    if (menuPosition == 0) showStatus();
    else if (menuPosition == 1) showRelayControl();
    else { page = LOGIN; pinCode = "0000"; pinPosition = 0; showLogin(); }
  }
}
void adminAction(int e) {
  if (e == EV_UP) { adminPosition = (adminPosition + 3) % 4; clickBeep(); showAdmin(); }
  else if (e == EV_DOWN) { adminPosition = (adminPosition + 1) % 4; clickBeep(); showAdmin(); }
  else if (e == EV_PRESS) {
    clickBeep();
    if (adminPosition == 0) enrollFingerprint();
    else if (adminPosition == 1) showAddRFID();
    else if (adminPosition == 2) { removeFpPosition = 0; showRemoveFP(); }
    else { removeCardPosition = 0; showRemoveRFID(); }
  }
}

// ---------------- Setup ----------------
void setup() {
  Serial.begin(115200);
  pinMode(BUZZER, OUTPUT); pinMode(JOY_SW, INPUT_PULLUP); analogReadResolution(12);
  pinMode(RELAY_PIN, OUTPUT); setRelay(false); // Keep relay OFF at startup.
  pinMode(EXIT_SWITCH_PIN, INPUT_PULLUP); // Exit button closes to GND.
  Wire.begin(OLED_SDA, OLED_SCL); oled.begin();
  rgb.begin(); rgb.setBrightness(45); rgbStartup();
  SPI.begin(RFID_SCK, RFID_MISO, RFID_MOSI, RFID_SS); rfid.PCD_Init();
  fingerSerial.begin(57600, SERIAL_8N1, FP_RX, FP_TX); finger.begin(57600); delay(200); fpReady = finger.verifyPassword();
  if (fpReady) { finger.getTemplateCount(); Serial.print("Saved fingerprints: "); Serial.println(finger.templateCount); }
  prefsReady = prefs.begin("doorlock", false);
  if (!prefsReady) {
    Serial.println("NVS ERROR: persistent storage unavailable; remote unlock disabled.");
  } else {
    deniedCards = prefs.getString("denyCards", "");
    deniedFingerprints = prefs.getString("denyFp", "");
    accessPolicyApplied = prefs.getBool("policyOk", false);
    // Keep the last website duration across reboots until the first heartbeat.
    unsigned long storedDuration = prefs.getUInt("unlockMs", UNLOCK_DURATION);
    if (storedDuration >= 500 && storedDuration <= MAX_REMOTE_UNLOCK_MS) {
      configuredUnlockDurationMs = storedDuration;
      activeUnlockDurationMs = storedDuration;
    }
    int storedRssi = prefs.getInt("proxRssi", PROXIMITY_RSSI_THRESHOLD);
    if (storedRssi <= -30 && storedRssi >= -90) proximityRssiThreshold = storedRssi;
    unsigned long storedCooldown = prefs.getUInt("proxCool", PROXIMITY_COOLDOWN_MS);
    if (storedCooldown >= 5000 && storedCooldown <= 300000) proximityCooldownMs = storedCooldown;
    activeProximityIds = normalizeBleIdCsv(prefs.getString("proxPeers", ""));
    disabledProximityIds = normalizeBleIdCsv(prefs.getString("proxOff", ""));
    proximityLocalPendingIds = "";
    if (prefsReady) prefs.remove("proxPend");
    loadProximityPeersNvs();
  }

  supabaseTlsClient.setCACert(SUPABASE_ROOT_CA);
  // Cap the TLS handshake so a stalled connect cannot pause BLE scanning for 120 s.
  supabaseTlsClient.setHandshakeTimeout(10);

  proximityMutex = xSemaphoreCreateMutex();
  heartbeatMutex = xSemaphoreCreateMutex();
  if (heartbeatMutex != nullptr) {
    xTaskCreatePinnedToCore(heartbeatNetworkTask, "supabase-hb", 10240, nullptr, 1,
                            &heartbeatTaskHandle, 0);
  }
  Serial.println("SMART GLASS DOOR LOCK"); Serial.println("RFID / OLED / BUZZER / JOYSTICK READY");
  Serial.println(fpReady ? "R307S READY" : "R307S ERROR"); Serial.println("Relay output initialized OFF on GPIO7");
  Serial.printf("DEVICE ID: %s\n", DEVICE_ID);
  Serial.printf("FIRMWARE: %s\n", FIRMWARE_VERSION);

  // Start Wi-Fi. Local RFID/fingerprint access remains available without cloud.
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  // Disable modem sleep so TLS handshakes and keep-alive reads are not delayed.
  WiFi.setSleep(false);
  WiFi.begin(wifiSSID, wifiPassword);
  Serial.println("WIFI: Connecting; local access remains available.");

  // Sinric Pro is optional. Leave its placeholders for now to keep it disabled.
  // Enter your own current Sinric values later to re-enable the original integration.
  if (sinricCredentialsConfigured()) {
    setupSinricPro();
  } else if (!SINRIC_PRO_ENABLED) {
    Serial.println("SINRIC: Disabled to save heap for Supabase TLS (set SINRIC_PRO_ENABLED 1 to enable).");
  } else {
    Serial.println("SINRIC: Credentials not configured; Sinric integration skipped.");
  }

  // Begin NTP setup; heartbeat waits for a valid clock before TLS validation.
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  ntpStarted = true;
  lastNtpAttemptAt = millis();

  // BLE proximity scanning runs on core 0 so the main door loop on core 1 is
  // never blocked. Pairing advertising is started only by a website command.
  setupProximityBle();
  if (proximityBleReady) {
    logProximityPeerTable("boot");
    logProximityBondStore("boot");
    mergeProximityBondIrks("boot");
    lastProximityBondSyncAt = millis();
    xTaskCreatePinnedToCore(proximityBleTask, "ble-proximity", 6144, nullptr, 1, nullptr, 0);
  }

  Serial.printf("HEAP: boot free=%lu largest=%lu\n",
                (unsigned long)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
  successBeep(); showHome();
}

// ---------------- Main loop ----------------
void loop() {
  serviceHeartbeatNetwork();
  serviceProximityUnlock();
  serviceProximityPairing();
  serviceProximityBonding();
  // Merge bonds from every paired phone so a local bond can supply its IRK even
  // when the cloud policy has not arrived or was lost.
  if (proximityBleReady && !proximityPairingActive &&
      millis() - lastProximityBondSyncAt >= 30000UL) {
    lastProximityBondSyncAt = millis();
    mergeProximityBondIrks("periodic");
  }
  if (proximityBleReady && !proximityPairingActive && proximityBondMergeRequested) {
    proximityBondMergeRequested = false;
    if (mergeProximityBondIrks("on-demand") > 0) clearProximityResolveCache();
  }
  bool wifiConnected = (WiFi.status() == WL_CONNECTED);

  // The standby screen shows the connection marker. Redraw it only when the
  // state changes, and only while standby is visible, so other screens never
  // flicker and no timer is touched.
  if (wifiConnected != standbyWifiShown && page == HOME && !doorUnlocked &&
      !partyMode && !grantBannerActive && homeRestoreAt == 0 && !remoteEnrollActive()) {
    drawStandbyScreen();
  }

  if (wifiConnected) {
    if (!wasWiFiConnected) {
      Serial.print("WIFI: Connected. IP: ");
      Serial.println(WiFi.localIP());
      // Force an immediate heartbeat after initial connection or reconnection.
      lastSupabaseHeartbeat = 0;
      wasWiFiConnected = true;
    }

    if (sinricStarted) {
      SinricPro.handle();
    }

    // During the BLE pairing window, keep HTTPS traffic away from the radio
    // while a phone is connected, and slow the keepalive otherwise. A finished
    // command (pending ACK) is still sent at once so the website sees the
    // pairing result while the phone link is open.
    bool blePairingLinkBusy = proximityPairingActive && proximityBleLinkActive();
    bool heartbeatDue = false;
    if (!blePairingLinkBusy || pendingRemoteAck.active) {
      unsigned long keepaliveMs = proximityPairingActive
        ? PROXIMITY_PAIR_KEEPALIVE_MS : ENROLL_KEEPALIVE_MS;
      // Backoff gates every retry, including ACK retries, until a valid HTTP
      // response clears heartbeatNextAttemptAt.
      if ((long)(millis() - heartbeatNextAttemptAt) >= 0) {
        heartbeatDue = heartbeatNow
          || (pendingRemoteAck.active
            ? (millis() - lastHeartbeatAttempt >= ACK_RETRY_INTERVAL)
            : remoteEnrollActive()
              ? (millis() - lastHeartbeatAttempt >= keepaliveMs)
              : (lastSupabaseHeartbeat == 0 || millis() - lastSupabaseHeartbeat >= HEARTBEAT_INTERVAL));
      }
    }

    if (heartbeatDue) {
      heartbeatNow = false;
      lastHeartbeatAttempt = millis();
      lastSupabaseHeartbeat = millis();
      sendSupabaseHeartbeat();
    }
  } else {
    wasWiFiConnected = false;
    if (millis() - lastWiFiAttempt >= WIFI_RECONNECT_INTERVAL) {
      lastWiFiAttempt = millis();
      Serial.println("WIFI: Waiting for connection...");
      WiFi.reconnect();
    }
  }

  serviceExitSwitch();
  int e = joystick();
  if (e == EV_LONGPRESS) {
    if (remoteEnrollActive()) {
      failRemoteEnrollment("cancelled-by-user");
      return;
    }
    if (page == HOME) showMainMenu();
    else showHome();
    return;
  }

  // The Access Granted banner holds for about one second, then the countdown
  // replaces it. A release shorter than the banner goes straight to standby.
  if (grantBannerActive &&
      (!doorUnlocked || millis() - grantBannerStartedAt >= GRANT_BANNER_MS)) {
    grantBannerActive = false;
    countdownOffsetMs = GRANT_BANNER_MS;
    lastUnlockSecondsShown = -1;
    if (doorUnlocked && !remoteRelayOverride && page == HOME) {
      unsigned long elapsed = millis() - unlockStarted;
      uint32_t remainingMs = elapsed >= activeUnlockDurationMs ? 0 : (uint32_t)(activeUnlockDurationMs - elapsed);
      drawUnlockedScreen(remainingMs);
    }
  }

  if (doorUnlocked && !remoteRelayOverride && millis() - unlockStarted >= activeUnlockDurationMs) {
    doorUnlocked = false;
    grantBannerActive = false;
    countdownOffsetMs = 0;
    if (partyMode) {
      // The access pulse ended, but Party Mode keeps the relay released.
      setRelay(true);
      rgbGreen();
      if (page == HOME) drawPartyScreen();
      reportSinricState(true);
    } else {
      setRelay(false);
      if (page == HOME) showAccessWaiting();
      reportSinricState(false);
      Serial.println("DOOR LOCKED - RELAY OFF");
    }
  }

  // Refresh the countdown once per second while the relay is released.
  if (doorUnlocked && !remoteRelayOverride && page == HOME && !grantBannerActive) {
    unsigned long elapsed = millis() - unlockStarted;
    uint32_t remainingMs = elapsed >= activeUnlockDurationMs ? 0 : (uint32_t)(activeUnlockDurationMs - elapsed);
    uint32_t seconds = (remainingMs + 999UL) / 1000UL;
    if ((int)seconds != lastUnlockSecondsShown) drawUnlockedScreen(remainingMs);
  }

  // Enrollment/delete confirmation screens disappear on their own.
  if (homeRestoreAt != 0 && (long)(millis() - homeRestoreAt) >= 0) {
    homeRestoreAt = 0;
    rgbOff();
    if (page == HOME && !doorUnlocked) showAccessWaiting();
  }

  if (remoteEnrollActive()) {
    serviceRemoteEnrollment();
    delay(2);
    return;
  }

  serviceFingerprintInventory();

  switch (page) {
    case HOME:
      // A short press opens the menu too, so the joystick always has an
      // immediate response; holding it still returns Home from any screen.
      if (e == EV_PRESS && !remoteEnrollActive()) { showMainMenu(); break; }
      if (!doorUnlocked && millis() > remoteEnrollCooldownUntil) { accessRFID(); if (!doorUnlocked) accessFingerprint(); }
      break;
    case MENU: mainMenuAction(e); break;
    case LOGIN: loginAction(e); break;
    case ADMIN: adminAction(e); break;
    case ADD_RFID: addCard(); break;
    case REMOVE_FP: removeFingerprintAction(e); break;
    case REMOVE_RFID: removeRFIDAction(e); break;
    case STATUS_PAGE: if (e == EV_PRESS) showMainMenu(); break;
    case RELAY_CONTROL:
      if (partyMode) { if (e == EV_PRESS) clickBeep(); drawPartyScreen(); break; }
      if (e == EV_PRESS) {
        if (!relayOn) {
          granted(); // Timed unlock with the website duration; auto-lock in loop().
        } else {
          doorUnlocked = false;
          remoteRelayOverride = false;
          setRelay(false);
          reportSinricState(false);
        }
        clickBeep();
        showRelayControl();
      }
      break;
  }
  // Short yield between passes: the heartbeat response is applied at the top of
  // the loop, so this delay is part of the tap-to-relay time.
  delay(2);
}
