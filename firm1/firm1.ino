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
#define FIRMWARE_VERSION "0.7.5-nimble-multi"
#define SINRIC_PRO_ENABLED 0

#define REMOTE_UNLOCK_TEST_MODE false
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
#define EXIT_SWITCH_PIN 3
#define EXIT_DEBOUNCE_MS 50UL

#define RELAY_ACTIVE_LOW true

#define MAX_CARDS 10
#define UNLOCK_DURATION 3000UL
#define LONG_PRESS_MS 1200UL
#define MAX_FINGERPRINT_ID 127
#define ENROLL_TIMEOUT_MS 90000UL
#define ENROLL_KEEPALIVE_MS 2000UL
#define FP_FIRST_TIMEOUT_MS 30000UL
#define FP_REMOVE_TIMEOUT_MS 25000UL
#define FP_SECOND_TIMEOUT_MS 30000UL

// =====================================================
// BLE PROXIMITY AUTO-UNLOCK (1..64+ devices)
// =====================================================
#ifndef PROXIMITY_RSSI_THRESHOLD
#define PROXIMITY_RSSI_THRESHOLD -77
#endif
#ifndef PROXIMITY_COOLDOWN_MS
#define PROXIMITY_COOLDOWN_MS 30000UL
#endif
#define PROXIMITY_PAIR_WINDOW_MS 90000UL
#define PROXIMITY_PAIR_WINDOW_SECONDS (PROXIMITY_PAIR_WINDOW_MS / 1000UL)
#define PROXIMITY_RESPONSE_GRACE_MS 500UL
#define PROXIMITY_SCAN_WINDOW_MS 600UL
#define PROXIMITY_SCAN_REST_MS 50UL
#define PROXIMITY_RSSI_SAMPLES 1
#define PROXIMITY_RSSI_CONFIRM 1
#define PROXIMITY_OUT_OF_RANGE_MS 2500UL
#define PROXIMITY_SCAN_RESTART_MS 30000UL

#ifndef PROXIMITY_MAX_TRACKED
#define PROXIMITY_MAX_TRACKED 64
#endif
#define PROXIMITY_FORGET_MS 4000UL
#ifndef MAX_PROXIMITY_PEERS
#define MAX_PROXIMITY_PEERS 64
#endif
#define PROXIMITY_RESOLVE_CACHE_SIZE 64
#define PROXIMITY_RESOLVE_CACHE_MS 60000UL
#define PROXIMITY_RESOLVE_NEGATIVE_MS 500UL
#define PROXIMITY_NEGATIVE_CACHE_SIZE 64
#define PROXIMITY_ID_CHARS 12
#define PROXIMITY_ID_BUF (PROXIMITY_ID_CHARS + 1)
#define PROXIMITY_BOND_LIST_MAX 64
#define PROXIMITY_RECENT_ENROLL_GRACE_MS 180000UL

// Tuned internal heap floors for BLE + Wi-Fi + mbedTLS on ESP32-S3.
#define HEARTBEAT_MIN_FREE_HEAP 40000UL
#define HEARTBEAT_MIN_LARGEST_BLOCK 32000UL
#define HEARTBEAT_HARD_MIN_LARGEST_BLOCK 26000UL
#define HEARTBEAT_HEAP_WAIT_MS 1200UL

#ifndef PROXIMITY_UNLOCK_QUEUE_SIZE
#define PROXIMITY_UNLOCK_QUEUE_SIZE 64
#endif
#define PROXIMITY_BOND_WAIT_MS 20000UL
#define PROXIMITY_BOND_IRK_GRACE_MS 5000UL
#define PROXIMITY_PAIR_KEEPALIVE_MS 15000UL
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

const unsigned long HEARTBEAT_INTERVAL = 250UL;
const unsigned long ACK_RETRY_INTERVAL = 250UL;
unsigned long lastSupabaseHeartbeat = 0;
unsigned long lastHeartbeatAttempt = 0;
bool heartbeatNow = false;
bool wasWiFiConnected = false;
bool ntpStarted = false;
bool ntpClockReadyLogged = false;
unsigned long lastNtpAttemptAt = 0;
const unsigned long HEARTBEAT_BACKOFF_MIN_MS = 1000UL;
const unsigned long HEARTBEAT_BACKOFF_MAX_MS = 8000UL;
unsigned long heartbeatBackoffMs = 0;
unsigned long heartbeatNextAttemptAt = 0;
int heartbeatFailureCount = 0;
bool heartbeatOfflineReported = false;
unsigned long lastClockWaitLogAt = 0;

volatile bool proximityScanPauseRequested = false;
volatile bool proximityScanPaused = false;
volatile bool proximityBondMergeRequested = false;
const unsigned long PROXIMITY_TLS_PAUSE_MIN_INTERVAL_MS = 1500UL;
unsigned long proximityScanPauseLastEndedAt = 0;

int heartbeatLastTlsError = 0;
uint32_t heartbeatLastFreeHeap = 0;
uint32_t heartbeatLastLargestBlock = 0;
bool heartbeatLastHeapGuardSkipped = false;
bool heartbeatLastHeapBelowTarget = false;
unsigned long lastHeartbeatDiagLogAt = 0;
unsigned long lastProximityBondSyncAt = 0;

bool standbyWifiShown = false;
bool partyMode = false;

SemaphoreHandle_t proximityMutex = nullptr;
SemaphoreHandle_t proximitySampleMutex = nullptr;
String activeProximityIds = "";
String disabledProximityIds = "";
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
volatile bool proximityPairBondRequested = false;
volatile uint16_t proximityPairConnHandle = 0;
volatile bool proximityPairLinkConnected = false;
volatile bool proximityPairSecurityDone = false;
String proximityPairReply = "WAITING";
unsigned long proximityPairLastSecurityLogAt = 0;
volatile bool proximityPairConnParamsRequested = false;
volatile unsigned long proximityPairConnectedAt = 0;

struct ProximityPeerRecord {
  char id[PROXIMITY_ID_BUF];
  uint8_t irk[16];
  bool hasIrk;
  unsigned long enrolledAtMs;
};
ProximityPeerRecord proximityPeers[MAX_PROXIMITY_PEERS];
int proximityPeerCount = 0;

struct ProximityBondIrkFallback {
  char id[PROXIMITY_ID_BUF];
  uint8_t irk[16];
  bool hasIrk;
};
ProximityBondIrkFallback proximityBondIrkFallbacks[PROXIMITY_BOND_LIST_MAX];
int proximityBondIrkFallbackCount = 0;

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

String deniedCards = "";
String deniedFingerprints = "";
bool accessPolicyApplied = false;
bool fpInventoryComplete = false;
int fpInventoryNextId = 1;
unsigned long fpInventoryLastAt = 0;

unsigned long homeRestoreAt = 0;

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
void resetProximitySamplesForId(const char *id);
void clearAllProximitySamples();
void logProximityPeerTable(const char *tag);
void logProximityBondStore(const char *tag);
int mergeProximityBondIrks(const char *tag);
void upsertProximityPeer(const String &id, const String &irk, bool persist, bool markRecentEnroll = false);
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
void irkBytesToHex(const uint8_t bytes[16], char out[33]);
void lockProximity();
void unlockProximity();

unsigned long configuredUnlockDurationMs = UNLOCK_DURATION;
unsigned long activeUnlockDurationMs = UNLOCK_DURATION;
int lastUnlockSecondsShown = -1;
const unsigned long GRANT_BANNER_MS = 1000;
bool grantBannerActive = false;
unsigned long grantBannerStartedAt = 0;
unsigned long countdownOffsetMs = 0;

// ---------------- RGB ----------------
void rgbColor(uint8_t r, uint8_t g, uint8_t b) { rgb.setPixelColor(0, rgb.Color(r, g, b)); rgb.show(); }
void rgbRed() { rgbColor(255, 0, 0); }
void rgbGreen() { rgbColor(0, 255, 0); }
void rgbBlue() { rgbColor(0, 0, 255); }
void rgbOff() { rgbColor(0, 0, 0); }
void rgbStartup() { rgbRed(); delay(250); rgbGreen(); delay(250); rgbBlue(); delay(250); rgbOff(); }

// ---------------- Relay & Display Prototypes ----------------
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

void setRelay(bool on) {
  relayOn = on;
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_LOW ? (on ? LOW : HIGH) : (on ? HIGH : LOW));
  Serial.println(on ? "RELAY: ON" : "RELAY: OFF");
}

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
  return time(nullptr) > 1760000000;
}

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
  heartbeatNow = true;
}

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
    if (name.length() > 0 && durationMs > GRANT_BANNER_MS + 500) showGrantedScreen(name);
    else drawUnlockedScreen(durationMs);
  }
  else draw4("REMOTE ACCESS", "DOOR: UNLOCKED", "Timed release", "Auto lock active");
  Serial.printf("REMOTE UNLOCK: relay ON for %lu ms\n", (unsigned long)durationMs);
  successBeep();
  reportSinricState(true);
}

void applyHeartbeatCommandResponse(const String &responseBody) {
  uint64_t advertisedDuration = jsonUint64Field(responseBody, "unlockDurationMs");
  if (advertisedDuration >= 500 && advertisedDuration <= MAX_REMOTE_UNLOCK_MS) {
    unsigned long nextDuration = (unsigned long)advertisedDuration;
    if (nextDuration != configuredUnlockDurationMs) {
      configuredUnlockDurationMs = nextDuration;
      if (prefsReady) prefs.putUInt("unlockMs", nextDuration);
      Serial.printf("CONFIG: unlock duration set to %lu ms\n", nextDuration);
    }
  }

  applyPartyMode(responseBody.indexOf("\"partyMode\":true") >= 0);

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

  if (isRemoteUnlock && (doorUnlocked || relayOn)) {
    Serial.println("REMOTE: relay already active; command rejected.");
    queueRemoteAck(commandId, nonce, false, "relay-already-active", 0, expiresAtMs, commandType);
    return;
  }

  if (!prefsReady) {
    Serial.println("REMOTE: NVS unavailable; command rejected.");
    queueRemoteAck(commandId, nonce, false, "replay-storage-unavailable", 0, expiresAtMs, commandType);
    return;
  }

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

  if (isRfidEnroll) {
    startRemoteEnrollment(commandId, nonce, "enroll-rfid", label, expiresAtMs);
  } else if (isProximityEnroll) {
    startRemoteEnrollment(commandId, nonce, "enroll-proximity", label, expiresAtMs, pairingCode);
  } else {
    startRemoteEnrollment(commandId, nonce, "enroll-fingerprint", label, expiresAtMs);
  }
}

void processHeartbeatResponse(const String &responseBody) {
  if (responseBody.indexOf("\"commandType\":\"remote-unlock\"") < 0) {
    applyAccessPolicy(responseBody);
    applyHeartbeatCommandResponse(responseBody);
  } else {
    applyHeartbeatCommandResponse(responseBody);
    applyAccessPolicy(responseBody);
  }
}

void buildHeartbeatPayload(String &payload) {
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
    payload += ",\"ackOnly\":true,\"enrolling\":{\"commandId\":\"" +
               remoteEnroll.commandId + "\",\"deliveryNonce\":\"" +
               remoteEnroll.deliveryNonce + "\"}";
  }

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
  vTaskDelay(pdMS_TO_TICKS(50));
}

void releaseProximityScanPause() {
  proximityScanPauseRequested = false;
  proximityScanPauseLastEndedAt = millis();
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
      supabaseTlsClient.stop();
      if (!pausedForTls) {
        while (proximityScanPauseLastEndedAt != 0 &&
               millis() - proximityScanPauseLastEndedAt < PROXIMITY_TLS_PAUSE_MIN_INTERVAL_MS) {
          vTaskDelay(pdMS_TO_TICKS(50));
        }
        pauseProximityScanForTls();
        pausedForTls = true;
      }
      unsigned long waitStart = millis();
      for (;;) {
        finalFreeHeap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        finalLargestBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        if (finalFreeHeap >= HEARTBEAT_MIN_FREE_HEAP &&
            finalLargestBlock >= HEARTBEAT_MIN_LARGEST_BLOCK) break;
        if (millis() - waitStart >= HEARTBEAT_HEAP_WAIT_MS) break;
        vTaskDelay(pdMS_TO_TICKS(25));
      }
      if (finalFreeHeap < HEARTBEAT_MIN_FREE_HEAP &&
          finalLargestBlock < HEARTBEAT_HARD_MIN_LARGEST_BLOCK) {
        skippedForHeap = true;
        supabaseTlsClient.stop();
        break;
      }
      if (finalFreeHeap < HEARTBEAT_MIN_FREE_HEAP ||
          finalLargestBlock < HEARTBEAT_MIN_LARGEST_BLOCK) {
        heartbeatLastHeapBelowTarget = true;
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
      if (!supabaseTlsClient.connect(SUPABASE_HOST, 443, 5000)) {
        char tlsText[96] = {0};
        int tlsError = supabaseTlsClient.lastError(tlsText, sizeof(tlsText));
        Serial.printf("SUPABASE: TLS handshake attempt %d failed tls_error=%d (%s) heap=%lu largest=%lu\n",
                      attempt + 1, tlsError, tlsText,
                      (unsigned long)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
                      (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
        finalCode = -1;
        finalTlsError = tlsError;
        finalFreeHeap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        finalLargestBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        supabaseTlsClient.stop();
        releaseProximityScanPause();
        pausedForTls = false;
        if (attempt == 0) {
          vTaskDelay(pdMS_TO_TICKS(150));
          continue;
        }
        break;
      }
      releaseProximityScanPause();
      pausedForTls = false;
    }

    HTTPClient http;
    http.setConnectTimeout(5000);
    http.setTimeout(7000);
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
    http.setTimeout(7000);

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
  if (pausedForTls) {
    releaseProximityScanPause();
    pausedForTls = false;
  }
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
                      (unsigned long)HEARTBEAT_HARD_MIN_LARGEST_BLOCK,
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

void drawCenteredText(const char *text, int y, const uint8_t *font) {
  oled.setFont(font);
  int w = (int)oled.getStrWidth(text);
  int x = (128 - w) / 2;
  if (x < 2) x = 2;
  oled.drawStr(x, y, text);
}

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
  if (width > maxWidth) {
    font = u8g2_font_6x12_tf;
    oled.setFont(font);
    width = (int)oled.getStrWidth(text);
  }
  int x = (128 - width) / 2;
  if (x < 0) x = 0;
  oled.drawStr(x, y, text);
}

void drawLockIcon(int x, int y, bool open) {
  if (open) {
    oled.drawHLine(x + 4, y, 9);
    oled.drawVLine(x + 4, y, 6);
  } else {
    oled.drawHLine(x + 4, y, 10);
    oled.drawVLine(x + 4, y, 6);
    oled.drawVLine(x + 13, y, 6);
  }
  oled.drawFrame(x, y + 7, 18, 11);
  oled.drawDisc(x + 9, y + 12, 1);
  oled.drawVLine(x + 9, y + 13, 2);
}

void drawWifiStatusIcon(bool connected) {
  oled.drawBox(115, 6, 2, 3);
  oled.drawBox(119, 4, 2, 5);
  oled.drawBox(123, 2, 2, 7);
  if (!connected) oled.drawLine(113, 10, 126, 1);
}

void drawStandbyLockIcon(int x, int y) {
  oled.drawHLine(x + 3, y, 14);
  oled.drawVLine(x + 3, y, 7);
  oled.drawVLine(x + 16, y, 7);
  oled.drawFrame(x, y + 7, 20, 15);
  oled.drawDisc(x + 10, y + 13, 1);
  oled.drawVLine(x + 10, y + 14, 3);
}

void drawStandbyScreen() {
  bool wifiUp = (WiFi.status() == WL_CONNECTED);
  oled.clearBuffer();
  drawWifiStatusIcon(wifiUp);
  standbyWifiShown = wifiUp;
  drawStandbyLockIcon(54, 0);
  drawCenteredFit("LOCKED", 46, u8g2_font_helvB24_tr, u8g2_font_helvB18_tr);
  drawCenteredText("RFID / Fingerprint", 56, u8g2_font_6x12_tf);
  drawCenteredText("scan to unlock", 63, u8g2_font_5x8_tf);
  oled.sendBuffer();
}

void drawPartyScreen() {
  oled.clearBuffer();
  drawCenteredFit("PARTY MODE", 20, u8g2_font_helvB18_tr, u8g2_font_helvB14_tr);
  drawCenteredFit("ACTIVE", 44, u8g2_font_helvB24_tr, u8g2_font_helvB18_tr);
  drawCenteredText("Door held unlocked", 56, u8g2_font_6x12_tf);
  drawCenteredText("turn off in the app", 63, u8g2_font_5x8_tf);
  oled.sendBuffer();
}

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

void drawGrantedScreen(const String &name) {
  oled.clearBuffer();
  drawCenteredFit("Access Granted", 23, u8g2_font_9x18B_tr, u8g2_font_helvB14_tr);
  if (name.length() > 0) {
    drawCenteredFit(name.c_str(), 50, u8g2_font_helvB18_tr, u8g2_font_helvB14_tr);
  }
  oled.sendBuffer();
}

void drawUnlockedScreen(uint32_t remainingMs) {
  uint32_t total = activeUnlockDurationMs == 0 ? 1 : (uint32_t)activeUnlockDurationMs;
  if (remainingMs > total) remainingMs = total;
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
  String out = "";
  for (size_t i = 0; i < uid.length(); i++) {
    char c = uid.charAt(i);
    if (c == ' ' || c == ':' || c == '-' || c == '_' || c == '.') continue;
    out += c;
  }
  out.toUpperCase();
  return out;
}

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
  if (!accessPolicyApplied) return true;
  return csvHas(deniedFingerprints, String(id));
}

void savePolicyValue(const char *key, const String &value, String &current) {
  if (current == value) return;
  current = value;
  if (prefsReady) prefs.putString(key, value);
}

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
    Serial.println("POLICY: heartbeat carried no accessPolicy; keeping stored deny-list and peer table.");
    return;
  }

  String cards = compactUidCsv(jsonStringField(policy, "disabledCards"));
  String fingerprints = jsonStringField(policy, "disabledFingerprints");

  savePolicyValue("denyCards", cards, deniedCards);
  savePolicyValue("denyFp", fingerprints, deniedFingerprints);

  accessPolicyApplied = true;
  if (prefsReady) prefs.putBool("policyOk", true);

  pruneDeniedCards();
  syncAllowedCards(compactUidCsv(jsonStringField(policy, "allowedCards")));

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

String executeCredentialDelete(const String &commandType, const String &uid, int templateId) {
  if (commandType == "delete-proximity" || commandType == "clear-proximity") {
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
  drawDeniedScreen();
  Serial.println("ACCESS DENIED"); deniedBeep();
  delay(220);
  drawDeniedScreen(true);
  delay(120);
  drawDeniedScreen(false);
  delay(360);
  if (partyMode) {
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
String formatBleAddress(const uint8_t *addr) {
  char buffer[18];
  snprintf(buffer, sizeof(buffer), "%02X:%02X:%02X:%02X:%02X:%02X",
           addr[0], addr[1], addr[2], addr[3], addr[4], addr[5]);
  return String(buffer);
}

#if defined(CONFIG_NIMBLE_ENABLED)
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

void lockProximitySamples() {
  if (proximitySampleMutex) xSemaphoreTake(proximitySampleMutex, portMAX_DELAY);
}

void unlockProximitySamples() {
  if (proximitySampleMutex) xSemaphoreGive(proximitySampleMutex);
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

bool rpaMatchesIrkOrdered(const uint8_t addr[6], const uint8_t key[16]) {
  // Resolvable private addresses have top two bits 01 (0x40).
  if ((addr[0] & 0xC0) != 0x40) return false;
  uint8_t prand[3] = {addr[0], addr[1], addr[2]};
  uint8_t hash[3] = {0, 0, 0};
  if (aesRpaHash(key, prand, hash) && memcmp(hash, &addr[3], 3) == 0) return true;
  uint8_t reversed[16];
  for (int i = 0; i < 16; i++) reversed[i] = key[15 - i];
  return aesRpaHash(reversed, prand, hash) && memcmp(hash, &addr[3], 3) == 0;
}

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
bool readBondDetails(const String &peer, String &canonicalId, String &irkHex) {
  int num = esp_ble_get_bond_device_num();
  if (num <= 0) return false;
  if (num > PROXIMITY_BOND_LIST_MAX) num = PROXIMITY_BOND_LIST_MAX;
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
  if (num > PROXIMITY_BOND_LIST_MAX) num = PROXIMITY_BOND_LIST_MAX;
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

void deleteAllBleBonds() {
  int num = esp_ble_get_bond_device_num();
  if (num <= 0) return;
  if (num > PROXIMITY_BOND_LIST_MAX) num = PROXIMITY_BOND_LIST_MAX;
  esp_ble_bond_dev_t *list = (esp_ble_bond_dev_t *)calloc((size_t)num, sizeof(esp_ble_bond_dev_t));
  if (!list) return;
  int count = num;
  if (esp_ble_get_bond_device_list(&count, list) == ESP_OK) {
    for (int i = 0; i < count; i++) esp_ble_remove_bond_device(list[i].bd_addr);
    Serial.printf("PROXIMITY: cleared %d stored BLE bond(s).\n", count);
  }
  free(list);
}
#elif defined(CONFIG_NIMBLE_ENABLED)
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
  ble_store_iterate(BLE_STORE_OBJ_TYPE_PEER_SEC, callback, &nimbleBondsCache);
  // The iterate callback returns 1 when the cache is full to stop walking the
  // store. Keep the entries already collected instead of discarding all of them.
  return nimbleBondsCache.count;
}

String nimbleBondIrkHex(const uint8_t irk[16], bool present) {
  if (!present) return "";
  bool nonzero = false;
  for (int k = 0; k < 16; k++) {
    if (irk[k] != 0) { nonzero = true; break; }
  }
  if (!nonzero) return "";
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
  ble_addr_t targets[PROXIMITY_BOND_LIST_MAX];
  int targetCount = 0;
  for (int i = 0; i < count; i++) {
    String bondId = normalizeBleId(formatNimbleAddress(nimbleBondsCache.entries[i].addr));
    String candidateIrk = nimbleBondIrkHex(nimbleBondsCache.entries[i].irk, nimbleBondsCache.entries[i].hasIrk);
    bool matches = (bondId == want) ||
                   (candidateIrk.length() == 32 && rpaMatchesIrk(want, candidateIrk));
    if (matches) targets[targetCount++] = nimbleBondsCache.entries[i].addr;
  }
  for (int i = 0; i < targetCount; i++) {
    ble_store_util_delete_peer(&targets[i]);
  }
}

void deleteAllBleBonds() {
  int count = collectNimbleBonds();
  if (count <= 0) return;
  ble_addr_t targets[PROXIMITY_BOND_LIST_MAX];
  int targetCount = 0;
  for (int i = 0; i < count && targetCount < PROXIMITY_BOND_LIST_MAX; i++) {
    targets[targetCount++] = nimbleBondsCache.entries[i].addr;
  }
  for (int i = 0; i < targetCount; i++) {
    ble_store_util_delete_peer(&targets[i]);
  }
  Serial.printf("PROXIMITY: cleared %d stored BLE bond(s).\n", targetCount);
}
#else
bool readBondDetails(const String &peer, String &canonicalId, String &irkHex) {
  (void)peer; (void)canonicalId; (void)irkHex;
  return false;
}
void deleteBleBondForPeer(const String &peer) { (void)peer; }
void deleteAllBleBonds() {}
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

bool isPeerRecentlyEnrolledLocked(int index, unsigned long now) {
  if (index < 0 || index >= proximityPeerCount) return false;
  unsigned long enrolledAt = proximityPeers[index].enrolledAtMs;
  return enrolledAt != 0 && (now - enrolledAt < PROXIMITY_RECENT_ENROLL_GRACE_MS);
}

bool upsertProximityPeerFixedLocked(const char *id, const uint8_t *irk, bool persist,
                                    bool markRecentEnroll = false) {
  char clean[PROXIMITY_ID_BUF];
  if (!normalizeBleIdCharsToBuf(id, clean, sizeof(clean))) return false;
  unsigned long now = millis();
  int index = findProximityPeerIndexLocked(clean);
  if (index >= 0) {
    bool changed = false;
    if (irk != nullptr && (!proximityPeers[index].hasIrk ||
        memcmp(proximityPeers[index].irk, irk, 16) != 0)) {
      memcpy(proximityPeers[index].irk, irk, 16);
      proximityPeers[index].hasIrk = true;
      changed = true;
    }
    if (markRecentEnroll) {
      proximityPeers[index].enrolledAtMs = now;
      changed = true;
    }
    if (persist && changed) saveProximityPeersNvsLocked();
    return changed;
  }
  if (proximityPeerCount < MAX_PROXIMITY_PEERS) {
    index = proximityPeerCount++;
  } else {
    index = MAX_PROXIMITY_PEERS - 1;
    for (int i = 0; i < proximityPeerCount; i++) {
      if (!proximityPeers[i].hasIrk && !isPeerRecentlyEnrolledLocked(i, now)) {
        index = i;
        break;
      }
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
  proximityPeers[index].enrolledAtMs = markRecentEnroll ? now : 0;
  if (persist) saveProximityPeersNvsLocked();
  return true;
}

bool upsertProximityPeerLocked(const String &id, const String &irk, bool persist,
                               bool markRecentEnroll = false) {
  uint8_t bytes[16];
  bool hasIrk = irkHexToBytes(irk, bytes);
  return upsertProximityPeerFixedLocked(id.c_str(), hasIrk ? bytes : nullptr,
                                        persist, markRecentEnroll);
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
  String updatedDisabled = removeFromCsv(disabledProximityIds, String(clean));
  if (updatedDisabled != disabledProximityIds) {
    disabledProximityIds = updatedDisabled;
    if (prefsReady) prefs.putString("proxOff", disabledProximityIds);
  }
  if (persist) saveProximityPeersNvsLocked();
}

void clearProximityPeersLocked(bool persist) {
  for (int i = 0; i < proximityPeerCount; i++) {
    if (prefsReady && proximityPeers[i].id[0] != '\0') {
      String key = nameKey("prox", String(proximityPeers[i].id));
      prefs.remove(key.c_str());
    }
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
  memset(proximityBondIrkFallbacks, 0, sizeof(proximityBondIrkFallbacks));
  proximityBondIrkFallbackCount = 0;
  proximityUnlockHead = 0;
  proximityUnlockTail = 0;
  proximityUnlockCount = 0;
  if (persist) saveProximityPeersNvsLocked();
}

void upsertProximityPeer(const String &id, const String &irk, bool persist,
                       bool markRecentEnroll) {
  lockProximity();
  upsertProximityPeerLocked(id, irk, persist, markRecentEnroll);
  unlockProximity();
}

void removeProximityPeer(const String &id, bool persist) {
  String clean = normalizeBleId(id);
  lockProximity();
  removeProximityPeerLocked(id, persist);
  unlockProximity();
  if (clean.length() >= 4) {
    deleteBleBondForPeer(clean);
    resetProximitySamplesForId(clean.c_str());
  }
  clearProximityResolveCache();
}

void clearProximityPeers(bool persist) {
  lockProximity();
  clearProximityPeersLocked(persist);
  unlockProximity();
  deleteAllBleBonds();
  clearProximityResolveCache();
  clearAllProximitySamples();
  Serial.println("PROXIMITY: peer table, resolve cache and presence state cleared.");
}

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
      proximityPeers[proximityPeerCount].enrolledAtMs = 0;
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
        proximityPeers[proximityPeerCount].enrolledAtMs = 0;
        proximityPeerCount++;
      }
    }
    saveProximityPeersNvsLocked();
  }
}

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

void syncProximityPolicy(const String &activeCsv, const String &disabledCsv, const String &irkCsv) {
  String active = normalizeBleIdCsv(activeCsv);
  String disabled = normalizeBleIdCsv(disabledCsv);
  unsigned long now = millis();
  lockProximity();
  if (disabledProximityIds != disabled) {
    disabledProximityIds = disabled;
    if (prefsReady) prefs.putString("proxOff", disabled);
  }
  if (proximityLocalPendingIds.length() > 0) {
    proximityLocalPendingIds = "";
    if (prefsReady) prefs.putString("proxPend", "");
  }
  bool changed = false;

  // Preserve any peer enrolled within the recent grace window if policy hasn't echoed it yet.
  String mergedActive = active;
  for (int i = 0; i < proximityPeerCount; i++) {
    if (proximityPeers[i].id[0] == '\0') continue;
    if (isPeerRecentlyEnrolledLocked(i, now) &&
        !csvHasFixed(disabled, proximityPeers[i].id) &&
        !csvHasFixed(mergedActive, proximityPeers[i].id)) {
      if (mergedActive.length() > 0) mergedActive += ",";
      mergedActive += proximityPeers[i].id;
    }
  }

  if (activeProximityIds != mergedActive) {
    activeProximityIds = mergedActive;
    if (prefsReady) prefs.putString("proxPeers", activeProximityIds);
    changed = true;
  }

  int activeCount = 0;
  int disabledCount = 0;
  int irkCount = 0;
  int irksApplied = 0;
  int start = 0;
  while (start < (int)mergedActive.length()) {
    int comma = mergedActive.indexOf(',', start);
    String token = mergedActive.substring(start, comma < 0 ? mergedActive.length() : comma);
    start = comma < 0 ? (int)mergedActive.length() : comma + 1;
    activeCount++;
    if (upsertProximityPeerLocked(token, "", false, false)) changed = true;
  }

  start = 0;
  while (start < (int)disabled.length()) {
    int comma = disabled.indexOf(',', start);
    String token = disabled.substring(start, comma < 0 ? disabled.length() : comma);
    start = comma < 0 ? (int)disabled.length() : comma + 1;
    disabledCount++;
    if (upsertProximityPeerLocked(token, "", false, false)) changed = true;
  }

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
      irksApplied++;
    }
  }

  // Keep a freshly paired peer while its ACK is pending or within recent-enroll grace window.
  String pendingAckBle = "";
  if (pendingRemoteAck.active && pendingRemoteAck.commandType == "enroll-proximity") {
    pendingAckBle = normalizeBleId(pendingRemoteAck.bleAddress);
  }

  int pruned = 0;
  int irksCleared = 0;
  int irksKept = 0;
  int protectedCount = 0;
  char prunedIds[MAX_PROXIMITY_PEERS][PROXIMITY_ID_BUF];
  int prunedIdCount = 0;
  for (int i = 0; i < proximityPeerCount; ) {
    char id[PROXIMITY_ID_BUF];
    strncpy(id, proximityPeers[i].id, PROXIMITY_ID_BUF - 1);
    id[PROXIMITY_ID_BUF - 1] = '\0';
    bool inPolicy = csvHasFixed(active, id) || csvHasFixed(disabled, id);
    bool protectedPendingAck = (pendingAckBle.length() >= 4 && pendingAckBle == String(id));
    bool protectedRecentEnroll = isPeerRecentlyEnrolledLocked(i, now) && !csvHasFixed(disabled, id);
    if (!inPolicy && !protectedPendingAck && !protectedRecentEnroll) {
      if (prefsReady) {
        String key = nameKey("prox", String(id));
        prefs.remove(key.c_str());
      }
      if (prunedIdCount < MAX_PROXIMITY_PEERS) {
        strncpy(prunedIds[prunedIdCount], id, PROXIMITY_ID_BUF - 1);
        prunedIds[prunedIdCount][PROXIMITY_ID_BUF - 1] = '\0';
        prunedIdCount++;
      }
      for (int j = i; j < proximityPeerCount - 1; j++) proximityPeers[j] = proximityPeers[j + 1];
      memset(&proximityPeers[proximityPeerCount - 1], 0, sizeof(ProximityPeerRecord));
      proximityPeerCount--;
      pruned++;
      changed = true;
      continue;
    }
    if (!inPolicy && (protectedPendingAck || protectedRecentEnroll)) {
      protectedCount++;
    }
    // Keep a valid local IRK when a partial heartbeat omits it from the IRK list.
    if (inPolicy && proximityPeers[i].hasIrk && irkCsv.length() > 0 && !proximityIrkCsvHasId(irkCsv, id)) {
      irksKept++;
    }
    i++;
  }
  if (changed) saveProximityPeersNvsLocked();
  int peersNow = proximityPeerCount;
  unlockProximity();
  for (int i = 0; i < prunedIdCount; i++) {
    deleteBleBondForPeer(String(prunedIds[i]));
    resetProximitySamplesForId(prunedIds[i]);
  }
  if (changed) clearProximityResolveCache();
  Serial.printf("PROXIMITY: policy sync active=%d disabled=%d irks=%d irksApplied=%d peers=%d protected=%d pruned=%d irksKept=%d irksCleared=%d changed=%d\n",
                activeCount, disabledCount, irkCount, irksApplied, peersNow, protectedCount, pruned,
                irksKept, irksCleared, changed ? 1 : 0);
  if (irksKept > 0) {
    Serial.printf("PROXIMITY: kept %d local IRK(s) missing from policy IRK list\n", irksKept);
  }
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

bool mergeBondIrkIntoPolicyPeer(const char *id, const uint8_t *irk, bool hasIrk) {
  if (id == nullptr || id[0] == '\0' || irk == nullptr || !hasIrk) return false;
  unsigned long now = millis();
  bool updated = false;
  lockProximity();
  int index = -1;
  int peerIdx = findProximityPeerIndexLocked(id);
  if (csvHasFixed(activeProximityIds, id) || csvHasFixed(disabledProximityIds, id) ||
      isPeerRecentlyEnrolledLocked(peerIdx, now)) {
    index = peerIdx;
  }
  if (index < 0) {
    for (int i = 0; i < proximityPeerCount; i++) {
      if (proximityPeers[i].hasIrk) continue;
      if (!csvHasFixed(activeProximityIds, proximityPeers[i].id) &&
          !csvHasFixed(disabledProximityIds, proximityPeers[i].id) &&
          !isPeerRecentlyEnrolledLocked(i, now)) continue;
      if (rpaMatchesIrkBytes(proximityPeers[i].id, irk)) {
        index = i;
        break;
      }
    }
  }
  if (index >= 0 && !proximityPeers[index].hasIrk) {
    memcpy(proximityPeers[index].irk, irk, 16);
    proximityPeers[index].hasIrk = true;
    updated = true;
  }
  unlockProximity();
  return updated;
}

void storeProximityBondIrkFallback(const char *id, const uint8_t *irk, bool hasIrk) {
  if (id == nullptr || irk == nullptr || !hasIrk) return;
  char clean[PROXIMITY_ID_BUF];
  if (!normalizeBleIdCharsToBuf(id, clean, sizeof(clean))) return;
  lockProximity();
  int index = -1;
  for (int i = 0; i < proximityBondIrkFallbackCount; i++) {
    if (strcmp(proximityBondIrkFallbacks[i].id, clean) == 0) { index = i; break; }
  }
  if (index < 0) {
    if (proximityBondIrkFallbackCount < PROXIMITY_BOND_LIST_MAX) {
      index = proximityBondIrkFallbackCount++;
    } else {
      index = PROXIMITY_BOND_LIST_MAX - 1;
    }
  }
  ProximityBondIrkFallback &entry = proximityBondIrkFallbacks[index];
  memset(&entry, 0, sizeof(entry));
  strncpy(entry.id, clean, PROXIMITY_ID_BUF - 1);
  entry.id[PROXIMITY_ID_BUF - 1] = '\0';
  memcpy(entry.irk, irk, 16);
  entry.hasIrk = true;
  unlockProximity();
}

int mergeProximityBondIrks(const char *tag) {
  int merged = 0;
  int skippedStale = 0;
  lockProximity();
  memset(proximityBondIrkFallbacks, 0, sizeof(proximityBondIrkFallbacks));
  proximityBondIrkFallbackCount = 0;
  unlockProximity();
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
          storeProximityBondIrkFallback(id, irk, hasIrk);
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
    storeProximityBondIrkFallback(id, irk, hasIrk);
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
      if (proximityPairingActive) {
        esp_ble_set_encryption(param->connect.remote_bda, ESP_BLE_SEC_ENCRYPT);
      }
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
    unlockProximity();
    Serial.printf("BLE[%lu ms]: phone connected - peer=%s ota=%s conn=%u itvl=%u latency=%u timeout=%u encrypted=%d bonded=%d authenticated=%d keySize=%u pairing=%d codeRequired=%d\n",
                  (unsigned long)millis(), peer.c_str(), ota.c_str(), (unsigned)desc->conn_handle,
                  (unsigned)desc->conn_itvl, (unsigned)desc->conn_latency,
                  (unsigned)desc->supervision_timeout,
                  desc->sec_state.encrypted, desc->sec_state.bonded,
                  desc->sec_state.authenticated, (unsigned)desc->sec_state.key_size,
                  pairing ? 1 : 0, legacyNoCode ? 0 : 1);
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
    bool resetReply = false;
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
                    (unsigned)event->subscribe.cur_notify, (unsigned)event->subscribe.cur_indicate);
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
  unsigned long now = millis();
  lockProximity();
  bool disabled = csvHasFixed(disabledProximityIds, id);
  bool allowed = !disabled && csvHasFixed(activeProximityIds, id);
  if (!allowed && !disabled) {
    int idx = findProximityPeerIndexLocked(id);
    if (idx >= 0 && isPeerRecentlyEnrolledLocked(idx, now)) {
      allowed = true;
    }
  }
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
  unsigned long cooldownUntil = 0;
  unsigned long unlockedAt = 0;
  unsigned long lastWaitLogAt = 0;
};
ProximitySample proximitySamples[PROXIMITY_MAX_TRACKED];

void clearProximityPresenceLocked(int slot, const char *reason) {
  if (slot < 0 || slot >= PROXIMITY_MAX_TRACKED) return;
  ProximitySample &sample = proximitySamples[slot];
  bool wasNear = sample.near;
  sample.near = false;
  sample.lastNearAt = 0;
  sample.count = 0;
  sample.next = 0;
  sample.streak = 0;
  sample.lastWaitLogAt = 0;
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

void resetProximitySamplesForId(const char *id) {
  if (id == nullptr || id[0] == '\0') return;
  lockProximitySamples();
  for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
    if (strcmp(proximitySamples[i].id, id) == 0) {
      memset(&proximitySamples[i], 0, sizeof(ProximitySample));
    }
  }
  unlockProximitySamples();
}

void clearAllProximitySamples() {
  lockProximitySamples();
  memset(proximitySamples, 0, sizeof(proximitySamples));
  unlockProximitySamples();
}

void extendProximitySampleTimers(unsigned long extraMs) {
  if (extraMs == 0) return;
  lockProximitySamples();
  for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
    if (proximitySamples[i].id[0] == '\0') continue;
    if (proximitySamples[i].lastSeen != 0) proximitySamples[i].lastSeen += extraMs;
    if (proximitySamples[i].lastNearAt != 0) proximitySamples[i].lastNearAt += extraMs;
    if (proximitySamples[i].lastWaitLogAt != 0) proximitySamples[i].lastWaitLogAt += extraMs;
  }
  unlockProximitySamples();
}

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

void clearProximityResolveCacheLocked() {
  memset(proximityResolveCache, 0, sizeof(proximityResolveCache));
  memset(proximityNegativeCache, 0, sizeof(proximityNegativeCache));
}

void clearProximityResolveCache() {
  lockProximity();
  clearProximityResolveCacheLocked();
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
  int average = 0;
  int threshold = proximityRssiThreshold;
  unsigned long cooldown = proximityCooldownMs;
  unsigned long waited = 0;
  bool logCooldownWait = false;
  bool queueUnlock = false;

  lockProximitySamples();
  int slot = -1;
  for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
    if (strcmp(proximitySamples[i].id, id) == 0) { slot = i; break; }
    if (slot < 0 && proximitySamples[i].id[0] == '\0') slot = i;
  }
  if (slot < 0) {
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
  if (sample.near && now - sample.lastSeen >= PROXIMITY_OUT_OF_RANGE_MS) {
    clearProximityPresenceLocked(slot, "gap");
  }
  sample.samples[sample.next] = rssi;
  sample.next = (sample.next + 1) % PROXIMITY_RSSI_SAMPLES;
  if (sample.count < PROXIMITY_RSSI_SAMPLES) sample.count++;
  sample.lastSeen = now;

  int total = 0;
  for (int i = 0; i < sample.count; i++) total += sample.samples[i];
  average = total / sample.count;

  if (average < threshold) {
    sample.streak = 0;
    if (sample.near && now - sample.lastNearAt >= PROXIMITY_OUT_OF_RANGE_MS) {
      clearProximityPresenceLocked(slot, "weak");
    } else if (!sample.near) {
      sample.count = 0;
      sample.next = 0;
    }
    unlockProximitySamples();
    return;
  }
  sample.lastNearAt = now;
  if (sample.near) {
    unlockProximitySamples();
    return;
  }
  sample.streak++;
  if (sample.streak < PROXIMITY_RSSI_CONFIRM) {
    unlockProximitySamples();
    return;
  }
  if (sample.unlockedAt != 0 && now - sample.unlockedAt < cooldown) {
    waited = now - sample.unlockedAt;
    if (sample.lastWaitLogAt == 0 || now - sample.lastWaitLogAt >= 2000UL) {
      sample.lastWaitLogAt = now;
      logCooldownWait = true;
    }
    unlockProximitySamples();
    if (logCooldownWait) {
      Serial.printf("PROXIMITY: %s in range but in cooldown (%lu/%lu ms)\n",
                    id, waited, cooldown);
    }
    return;
  }

  sample.near = true;
  sample.unlockedAt = now;
  sample.cooldownUntil = now + cooldown;
  sample.count = 0;
  sample.next = 0;
  sample.streak = 0;
  sample.lastWaitLogAt = 0;
  queueUnlock = true;
  unlockProximitySamples();

  if (queueUnlock) {
    if (enqueueProximityUnlock(id)) {
      Serial.printf("PROXIMITY: %s filtered RSSI %d >= %d dBm - queued unlock (cooldown %lu ms)\n",
                    id, average, threshold, cooldown);
    } else {
      Serial.printf("PROXIMITY: %s filtered RSSI %d >= %d dBm - already queued\n",
                    id, average, threshold, cooldown);
    }
  }
}

bool proximityIrkLookupLocked(const char *observed, char *canonical, unsigned long now) {
  if (observed == nullptr || canonical == nullptr) return false;
  if (strlen(observed) != PROXIMITY_ID_CHARS) return false;
  int bestIndex = -1;
  int bestRank = -1;
  for (int i = 0; i < proximityPeerCount; i++) {
    if (!proximityPeers[i].hasIrk) continue;
    if (!rpaMatchesIrkBytes(observed, proximityPeers[i].irk)) continue;
    int rank = 1;
    if (csvHasFixed(activeProximityIds, proximityPeers[i].id) ||
        isPeerRecentlyEnrolledLocked(i, now)) {
      rank = 3;
    } else if (csvHasFixed(disabledProximityIds, proximityPeers[i].id)) {
      rank = 2;
    }
    if (rank > bestRank) {
      bestIndex = i;
      bestRank = rank;
      if (rank == 3) break;
    }
  }
  if (bestIndex < 0) {
    for (int i = 0; i < proximityBondIrkFallbackCount; i++) {
      if (!proximityBondIrkFallbacks[i].hasIrk) continue;
      if (!rpaMatchesIrkBytes(observed, proximityBondIrkFallbacks[i].irk)) continue;
      int peerIdx = findProximityPeerIndexLocked(proximityBondIrkFallbacks[i].id);
      bool allowedCandidate = csvHasFixed(activeProximityIds, proximityBondIrkFallbacks[i].id) ||
                              csvHasFixed(disabledProximityIds, proximityBondIrkFallbacks[i].id) ||
                              isPeerRecentlyEnrolledLocked(peerIdx, now);
      if (!allowedCandidate) continue;
      strncpy(canonical, proximityBondIrkFallbacks[i].id, PROXIMITY_ID_BUF - 1);
      canonical[PROXIMITY_ID_BUF - 1] = '\0';
      Serial.printf("PROXIMITY: bond IRK resolved rotating RPA %s -> %s (policy IRK did not match)\n",
                    observed, canonical);
      return true;
    }
    return false;
  }
  strncpy(canonical, proximityPeers[bestIndex].id, PROXIMITY_ID_BUF - 1);
  canonical[PROXIMITY_ID_BUF - 1] = '\0';
  return true;
}

bool resolveProximityAddress(const char *observed, char *canonical) {
  if (observed == nullptr || observed[0] == '\0' || canonical == nullptr) return false;
  unsigned long now = millis();
  bool found = false;
  bool cacheHit = false;
  bool negativeHit = false;

  lockProximity();
  for (int i = 0; i < PROXIMITY_RESOLVE_CACHE_SIZE; i++) {
    if (proximityResolveCache[i].observed[0] != '\0' &&
        strcmp(proximityResolveCache[i].observed, observed) == 0 &&
        now < proximityResolveCache[i].expiresAt) {
      strncpy(canonical, proximityResolveCache[i].canonical, PROXIMITY_ID_BUF - 1);
      canonical[PROXIMITY_ID_BUF - 1] = '\0';
      found = true;
      cacheHit = true;
      break;
    }
  }
  if (!found) {
    for (int i = 0; i < PROXIMITY_NEGATIVE_CACHE_SIZE; i++) {
      if (proximityNegativeCache[i].observed[0] != '\0' &&
          strcmp(proximityNegativeCache[i].observed, observed) == 0 &&
          now < proximityNegativeCache[i].expiresAt) {
        negativeHit = true;
        break;
      }
    }
  }

  if (!found && !negativeHit) {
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
    if (!found) found = proximityIrkLookupLocked(observed, canonical, now);

    if (found) {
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
  }
  unlockProximity();

  if (!found && strlen(observed) == PROXIMITY_ID_CHARS) {
    static unsigned long lastOnDemandBondSyncAt = 0;
    unsigned long nowBond = millis();
    if (lastOnDemandBondSyncAt == 0 || nowBond - lastOnDemandBondSyncAt >= 5000UL) {
      lastOnDemandBondSyncAt = nowBond;
      proximityBondMergeRequested = true;
    }
  }

  if (found && !cacheHit) {
    if (strcmp(canonical, observed) != 0) {
      Serial.printf("PROXIMITY: resolved rotating RPA %s -> %s\n", observed, canonical);
    } else {
      Serial.printf("PROXIMITY: resolved static ID %s\n", observed);
    }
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
      int fallbackCount = 0;
      lockProximity();
      peerCount = proximityPeerCount;
      for (int i = 0; i < proximityPeerCount; i++) {
        if (proximityPeers[i].hasIrk) irkCount++;
      }
      fallbackCount = proximityBondIrkFallbackCount;
      unlockProximity();
      char reason[96];
      snprintf(reason, sizeof(reason),
               "no matching peer or IRK (peers=%d irks=%d bondFallbacks=%d topBits=%d)",
               peerCount, irkCount, fallbackCount,
               (int)((hexNibble(observed[0]) << 4 | hexNibble(observed[1])) >> 6));
      logProximityReject(observed, reason);
      return;
    }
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
  scan->setWindow(100);
  unsigned long scanStartedAt = 0;
  bool wasPaused = false;
  unsigned long pauseStartedAt = 0;
  for (;;) {
    if (proximityPairingActive || proximityScanPauseRequested) {
      if (!wasPaused) {
        pauseStartedAt = millis();
        wasPaused = true;
      }
      if (scan->isScanning()) {
        scan->stop();
        scan->clearResults();
      }
      proximityScanPaused = true;
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }
    proximityScanPaused = false;
    if (wasPaused) {
      extendProximitySampleTimers(millis() - pauseStartedAt);
      wasPaused = false;
    }
    if (!scan->isScanning()) {
      scan->clearResults();
      if (!scan->start(0, nullptr, false)) {
        vTaskDelay(pdMS_TO_TICKS(500));
      } else {
        scanStartedAt = millis();
      }
    }
    unsigned long now = millis();
    if (scanStartedAt != 0 && now - scanStartedAt >= PROXIMITY_SCAN_RESTART_MS) {
      unsigned long restartAt = millis();
      if (scan->isScanning()) scan->stop();
      scan->clearResults();
      extendProximitySampleTimers(millis() - restartAt);
      if (scan->start(0, nullptr, false)) scanStartedAt = millis();
      else scanStartedAt = 0;
      now = millis();
    }
    lockProximitySamples();
    for (int i = 0; i < PROXIMITY_MAX_TRACKED; i++) {
      if (proximitySamples[i].id[0] == '\0') continue;
      if (proximitySamples[i].near &&
          now - proximitySamples[i].lastSeen >= PROXIMITY_OUT_OF_RANGE_MS) {
        clearProximityPresenceLocked(i, "absent");
      }
      bool cooldownDone = proximitySamples[i].unlockedAt == 0 ||
        now - proximitySamples[i].unlockedAt >= proximityCooldownMs;
      if (!proximitySamples[i].near && cooldownDone &&
          now - proximitySamples[i].lastSeen > PROXIMITY_FORGET_MS) {
        memset(&proximitySamples[i], 0, sizeof(ProximitySample));
      }
    }
    unlockProximitySamples();
    vTaskDelay(pdMS_TO_TICKS(PROXIMITY_SCAN_REST_MS));
  }
}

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
    if (doorUnlocked || relayOn || partyMode || remoteEnrollActive()) {
      lockProximity();
      popProximityUnlockLocked();
      unlockProximity();
      return;
    }
    if (millis() < remoteEnrollCooldownUntil) return;

    lockProximity();
    popProximityUnlockLocked();
    unlockProximity();
    Serial.printf("PROXIMITY: active phone %s in range - unlocking door.\n", id);
    queueLocalAccessEvent("proximity", String(id), true);
    granted(proximityDisplayName(String(id)));
    return;
  }
}

// ---------------- Cloud-initiated RFID / fingerprint / proximity enrollment ----------------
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
    String peerId = normalizeBleId(bleAddress);
    lockProximity();
    if (peerId.length() >= 4) {
      String cleanIrk = normalizeIrkHex(irk);
      uint8_t irkBytes[16];
      bool hasIrk = cleanIrk.length() == 32 && irkHexToBytes(cleanIrk, irkBytes);
      upsertProximityPeerFixedLocked(peerId.c_str(), hasIrk ? irkBytes : nullptr, false, true);
      saveProximityPeersNvsLocked();
      if (!csvHasFixed(activeProximityIds, peerId.c_str()) &&
          !csvHasFixed(disabledProximityIds, peerId.c_str())) {
        if (activeProximityIds.length() > 0) activeProximityIds += ",";
        activeProximityIds += peerId;
        if (prefsReady) prefs.putString("proxPeers", activeProximityIds);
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
  if (!isProximityEnroll && timeExpired) {
    failRemoteEnrollment("enrollment-timeout");
    return;
  }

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

    unsigned long pollNow = millis();
    if ((!remoteEnroll.bondFound || remoteEnroll.bondIrk.length() != 32) &&
        (remoteEnroll.lastBondPollAt == 0 || pollNow - remoteEnroll.lastBondPollAt >= 250UL)) {
      remoteEnroll.lastBondPollAt = pollNow;
      String pollCanonical = "";
      String pollIrk = "";
      if (readBondDetails(address, pollCanonical, pollIrk)) {
        bool wasFound = remoteEnroll.bondFound;
        String previousIrk = remoteEnroll.bondIrk;
        remoteEnroll.bondFound = true;
        remoteEnroll.bondCanonical = pollCanonical;
        remoteEnroll.bondIrk = pollIrk;
        if (!wasFound || (pollIrk.length() == 32 && previousIrk != pollIrk)) {
          Serial.printf("BLE: bond found for %s -> %s irk=%s\n",
                        address.c_str(), pollCanonical.c_str(),
                        pollIrk.length() == 32 ? "yes" : "no");
        }
      }
    }
    String canonical = address;
    String irk = "";
    if (remoteEnroll.bondFound) {
      if (normalizeBleId(remoteEnroll.bondCanonical).length() == 12) canonical = remoteEnroll.bondCanonical;
      if (remoteEnroll.bondIrk.length() == 32) irk = remoteEnroll.bondIrk;
    }
    unsigned long waited = (detectedAt > 0 && millis() >= detectedAt) ? millis() - detectedAt : 0;
    if (detectedAt == 0 || waited < PROXIMITY_RESPONSE_GRACE_MS) return;
    if (!remoteEnroll.bondFound && detectedAt > 0 && waited < PROXIMITY_BOND_WAIT_MS) {
      return;
    }
    if (remoteEnroll.bondFound && irk.length() != 32 && detectedAt > 0 &&
        waited < PROXIMITY_BOND_IRK_GRACE_MS) {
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
    upsertProximityPeer(canonical, irk, true, true);
    Serial.printf("BLE: enrollment saved peer=%s irk=%s\n",
                  normalizeBleId(canonical).c_str(), irk.length() == 32 ? "yes" : "no");
    if (irk.length() != 32) {
      Serial.println("BLE WARNING: paired without IRK; rotating RPAs may not resolve. Re-pair the phone or check bond IRK.");
    }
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
  pinMode(RELAY_PIN, OUTPUT); setRelay(false);
  pinMode(EXIT_SWITCH_PIN, INPUT_PULLUP);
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
    prefs.remove("proxPend");
    loadProximityPeersNvs();
  }

  supabaseTlsClient.setCACert(SUPABASE_ROOT_CA);
  supabaseTlsClient.setHandshakeTimeout(10);

  proximityMutex = xSemaphoreCreateMutex();
  proximitySampleMutex = xSemaphoreCreateMutex();
  heartbeatMutex = xSemaphoreCreateMutex();
  if (heartbeatMutex != nullptr) {
    xTaskCreatePinnedToCore(heartbeatNetworkTask, "supabase-hb", 10240, nullptr, 1,
                            &heartbeatTaskHandle, 0);
  }
  Serial.println("SMART GLASS DOOR LOCK"); Serial.println("RFID / OLED / BUZZER / JOYSTICK READY");
  Serial.println(fpReady ? "R307S READY" : "R307S ERROR"); Serial.println("Relay output initialized OFF on GPIO7");
  Serial.printf("DEVICE ID: %s\n", DEVICE_ID);
  Serial.printf("FIRMWARE: %s\n", FIRMWARE_VERSION);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  WiFi.begin(wifiSSID, wifiPassword);
  Serial.println("WIFI: Connecting; local access remains available.");

  if (sinricCredentialsConfigured()) {
    setupSinricPro();
  } else if (!SINRIC_PRO_ENABLED) {
    Serial.println("SINRIC: Disabled to save heap for Supabase TLS (set SINRIC_PRO_ENABLED 1 to enable).");
  } else {
    Serial.println("SINRIC: Credentials not configured; Sinric integration skipped.");
  }

  configTime(0, 0, "pool.ntp.org", "time.google.com");
  ntpStarted = true;
  lastNtpAttemptAt = millis();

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

  if (wifiConnected != standbyWifiShown && page == HOME && !doorUnlocked &&
      !partyMode && !grantBannerActive && homeRestoreAt == 0 && !remoteEnrollActive()) {
    drawStandbyScreen();
  }

  if (wifiConnected) {
    if (!wasWiFiConnected) {
      Serial.print("WIFI: Connected. IP: ");
      Serial.println(WiFi.localIP());
      lastSupabaseHeartbeat = 0;
      wasWiFiConnected = true;
    }

    if (sinricStarted) {
      SinricPro.handle();
    }

    bool blePairingLinkBusy = proximityPairingActive && proximityBleLinkActive();
    bool heartbeatDue = false;
    if (!blePairingLinkBusy || pendingRemoteAck.active) {
      unsigned long keepaliveMs = proximityPairingActive
        ? PROXIMITY_PAIR_KEEPALIVE_MS : ENROLL_KEEPALIVE_MS;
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

  if (doorUnlocked && !remoteRelayOverride && page == HOME && !grantBannerActive) {
    unsigned long elapsed = millis() - unlockStarted;
    uint32_t remainingMs = elapsed >= activeUnlockDurationMs ? 0 : (uint32_t)(activeUnlockDurationMs - elapsed);
    uint32_t seconds = (remainingMs + 999UL) / 1000UL;
    if ((int)seconds != lastUnlockSecondsShown) drawUnlockedScreen(remainingMs);
  }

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
          granted();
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
  delay(2);
}