// ESP32 developer example for Arduino Maker Workshop. Requires ArduinoJson 7.
// Keep the test interface out of production builds.
#include <ArduinoJson.h>
#include <esp_random.h>

static char buildId[] = "dev-" __DATE__ "-" __TIME__;
static char bootId[9];
static char line[1536];
static size_t used;
static bool overflow;
static uint32_t nextAnnouncement;

static void sendLine(const JsonDocument &doc) {
  serializeJson(doc, Serial);
  Serial.write('\n');
}

static void announce() {
  JsonDocument ready;
  ready["amw"] = 1;
  ready["type"] = "ready";
  ready["firmware"] = "workshop-demo";
  ready["build"] = buildId;
  ready["boot"] = bootId;
  JsonArray tests = ready["tests"].to<JsonArray>();
  tests.add("benchmark");
  tests.add("memory");
  sendLine(ready);
}

static void runTest() {
  JsonDocument request;
  if (deserializeJson(request, line, used) || request["amw"] != 1 ||
      request["command"] != "test" || !request["params"].is<JsonObject>()) return;
  const char *id = request["id"] | "";
  if (strlen(id) != 36 || strspn(id, "0123456789abcdef-") != 36) return;

  JsonDocument reply;
  reply["amw"] = 1;
  reply["id"] = id;
  reply["status"] = "failed";
  JsonObject metrics = reply["metrics"].to<JsonObject>();
  JsonObject params = request["params"];
  if (request["name"] == "memory" && params.size() == 0) {
    metrics["free_heap_bytes"] = ESP.getFreeHeap();
    metrics["minimum_free_heap_bytes"] = ESP.getMinFreeHeap();
    reply["status"] = "passed";
  } else if (request["name"] == "benchmark" && (params.size() == 0 ||
             (params.size() == 1 && params["iterations"].is<uint32_t>()))) {
    const uint32_t n = params["iterations"] | 10000u;
    if (n >= 1 && n <= 50000) {
      // Force the additions to execute, then check against the closed form.
      volatile uint32_t sum = 0;
      const uint32_t start = micros();
      for (uint32_t i = 1; i <= n; ++i) sum = sum + i;
      const uint32_t elapsed = micros() - start;
      metrics["iterations"] = n;
      metrics["elapsed_us"] = elapsed;
      metrics["sum"] = static_cast<uint32_t>(sum);
      if (sum == n * (n + 1) / 2) reply["status"] = "passed";
    } else {
      reply["message"] = "Use 1 to 50000 iterations.";
    }
  } else {
    reply["message"] = "Unknown test or invalid parameters.";
  }
  sendLine(reply);
}

void setup() {
  Serial.begin(115200);
  // Use a unique release or CI build identifier in your own project.
  for (char &c : buildId) {
    if (c == ' ' || c == ':') c = '-';
  }
  snprintf(bootId, sizeof(bootId), "%08lx", (unsigned long)esp_random());
}

void loop() {
  if (int32_t(millis() - nextAnnouncement) >= 0) {
    announce();
    nextAnnouncement = millis() + 1000;
  }
  while (Serial.available()) {
    const int c = Serial.read();
    if (c == '\n') {
      if (!overflow && used) runTest();
      used = 0;
      overflow = false;
    } else if (c >= 0 && c != '\r') {
      if (used < sizeof(line)) line[used++] = char(c);
      else overflow = true;
    }
  }
  delay(1);
}
