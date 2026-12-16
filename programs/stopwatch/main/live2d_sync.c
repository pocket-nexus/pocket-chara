/*
 * SPDX-License-Identifier: MIT
 *
 * Pull-on-Demand Sync + QR Wi-Fi Provisioning for M5Stack StopWatch (ESP32-S3).
 */
#include "live2d_sync.h"
#include "live2d_chars.h"

#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_rom_crc.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "nvs.h"
#include "nvs_flash.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *TAG = "live2d_sync";

#define NVS_NS "pocket_sync"
#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAIL_BIT BIT1
#define SYNC_DNS_PORT 53
#define MAX_MANIFEST_BYTES (32 * 1024)
#define MAX_DOWNLOAD_BYTES (1800 * 1024)

#define L2D_MAGIC 0x5044324CU
#define MOTP_MAGIC 0x50544F4DU
#define SCNP_MAGIC 0x504E4353U

typedef struct {
  char ssid[33];
  char pass[65];
  char url[128];
  char token[32];
} sync_cfg_t;

static sync_cfg_t s_cfg;
static bool s_wifi_inited = false;
static esp_netif_t *s_sta_netif = NULL;
static esp_netif_t *s_ap_netif = NULL;
static EventGroupHandle_t s_wifi_ev = NULL;
static esp_event_handler_instance_t s_ev_wifi = NULL;
static esp_event_handler_instance_t s_ev_ip = NULL;

static volatile bool s_busy = false;
static volatile bool s_cancel = false;
static volatile bool s_qr_active = false;
static volatile bool s_dns_run = false;
static volatile bool s_dns_alive = false;
static httpd_handle_t s_httpd = NULL;
static char s_ap_ssid[33];
static char s_ap_pass[24];
static volatile bool s_auto_sync_after_save = false;

static uint32_t rd_u32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static void publish_state(const char *state, const char *msg, const char *qr) {
  m5_pocket_bridge_set_text("syncState", state ? state : "idle");
  if (msg)
    m5_pocket_bridge_set_text("syncMsg", msg);
  if (qr)
    m5_pocket_bridge_set_text("syncQr", qr);
  m5_pocket_bridge_set_bool("syncHasWifi", s_cfg.ssid[0] != '\0');
  m5_pocket_bridge_set_text("syncWifiSsid", s_cfg.ssid);
}

static void load_nvs_cfg(void) {
  memset(&s_cfg, 0, sizeof(s_cfg));
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_WIFI_STA);
  snprintf(s_cfg.token, sizeof(s_cfg.token), "sw-%02x%02x%02x", mac[3], mac[4],
           mac[5]);

  nvs_handle_t h;
  if (nvs_open(NVS_NS, NVS_READONLY, &h) == ESP_OK) {
    size_t len = sizeof(s_cfg.ssid);
    nvs_get_str(h, "ssid", s_cfg.ssid, &len);
    len = sizeof(s_cfg.pass);
    nvs_get_str(h, "pass", s_cfg.pass, &len);
    len = sizeof(s_cfg.url);
    nvs_get_str(h, "url", s_cfg.url, &len);
    len = sizeof(s_cfg.token);
    char tok[32] = {0};
    if (nvs_get_str(h, "token", tok, &len) == ESP_OK && tok[0])
      snprintf(s_cfg.token, sizeof(s_cfg.token), "%s", tok);
    nvs_close(h);
  }
}

static void save_nvs_cfg(void) {
  nvs_handle_t h;
  if (nvs_open(NVS_NS, NVS_READWRITE, &h) == ESP_OK) {
    nvs_set_str(h, "ssid", s_cfg.ssid);
    nvs_set_str(h, "pass", s_cfg.pass);
    nvs_set_str(h, "url", s_cfg.url);
    nvs_set_str(h, "token", s_cfg.token);
    nvs_commit(h);
    nvs_close(h);
  }
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id,
                               void *data) {
  (void)arg;
  (void)data;
  if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
    esp_wifi_connect();
  } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
    if (s_wifi_ev)
      xEventGroupSetBits(s_wifi_ev, WIFI_FAIL_BIT);
  } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
    if (s_wifi_ev)
      xEventGroupSetBits(s_wifi_ev, WIFI_CONNECTED_BIT);
  }
}

static esp_err_t ensure_wifi_inited(void) {
  if (s_wifi_inited)
    return ESP_OK;
  esp_err_t err = esp_netif_init();
  if (err != ESP_OK && err != ESP_ERR_INVALID_STATE)
    return err;
  err = esp_event_loop_create_default();
  if (err != ESP_OK && err != ESP_ERR_INVALID_STATE)
    return err;
  if (!s_sta_netif)
    s_sta_netif = esp_netif_create_default_wifi_sta();
  if (!s_ap_netif)
    s_ap_netif = esp_netif_create_default_wifi_ap();
  wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
  err = esp_wifi_init(&cfg);
  if (err != ESP_OK && err != ESP_ERR_WIFI_INIT_STATE)
    return err;
  if (!s_wifi_ev)
    s_wifi_ev = xEventGroupCreate();
  esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID,
                                      wifi_event_handler, NULL, &s_ev_wifi);
  esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP,
                                      wifi_event_handler, NULL, &s_ev_ip);
  s_wifi_inited = true;
  return ESP_OK;
}

/* ---- QR Wi-Fi Captive Portal Provisioning ---- */

static const char PORTAL_HTML_FMT[] =
    "<!doctype html><html><head><meta charset=utf-8>"
    "<meta name=viewport content='width=device-width,initial-scale=1'>"
    "<title>StopWatch Sync Setup</title>"
    "<style>"
    "body{margin:0;padding:24px;font-family:-apple-system,system-ui,sans-serif;"
    "background:#0f172a;color:#f8fafc}"
    ".card{max-width:420px;margin:0 auto;background:#1e293b;border-radius:18px;"
    "padding:22px;border:1px solid #334155}"
    "h1{margin:0 0 6px;font-size:20px;font-weight:700}"
    "p{margin:0 0 18px;font-size:14px;color:#94a3b8;line-height:1.45}"
    "label{display:block;font-size:13px;font-weight:600;color:#cbd5e1;margin:12px 0 6px}"
    "input{width:100%%;box-sizing:border-box;padding:11px 12px;border-radius:10px;"
    "border:1px solid #475569;background:#0f172a;color:#fff;font-size:15px}"
    "button{margin-top:18px;width:100%%;padding:13px;border:0;border-radius:12px;"
    "background:#fb7185;color:#fff;font-size:15px;font-weight:700;cursor:pointer}"
    "</style></head><body><div class=card>"
    "<h1>StopWatch Wi-Fi &amp; Sync</h1>"
    "<p>Device ID: <b>%s</b>. Wi-Fi stays off until you tap Sync or plug in USB-C.</p>"
    "<form method=POST action=/save>"
    "<label>Wi-Fi Network (2.4 GHz)</label><input name=ssid value='%s' required>"
    "<label>Wi-Fi Password</label><input name=pass type=password value='%s'>"
    "<label>Sync Server URL</label><input name=url value='%s' placeholder='http://192.168.1.50:8787' required>"
    "<label>Device Token</label><input name=token value='%s'>"
    "<button type=submit>Save &amp; Sync Now</button>"
    "</form></div></body></html>";

static void url_decode(char *dst, size_t dst_sz, const char *src, size_t len) {
  size_t out = 0;
  for (size_t i = 0; i < len && out + 1 < dst_sz; i++) {
    if (src[i] == '+') {
      dst[out++] = ' ';
    } else if (src[i] == '%' && i + 2 < len &&
               isxdigit((unsigned char)src[i + 1]) &&
               isxdigit((unsigned char)src[i + 2])) {
      char hex[3] = {src[i + 1], src[i + 2], 0};
      dst[out++] = (char)strtol(hex, NULL, 16);
      i += 2;
    } else {
      dst[out++] = src[i];
    }
  }
  dst[out] = '\0';
}

static void parse_form_field(const char *body, const char *key, char *dst,
                             size_t dst_sz) {
  size_t klen = strlen(key);
  const char *p = body;
  while (p && *p) {
    if (strncmp(p, key, klen) == 0 && p[klen] == '=') {
      const char *val = p + klen + 1;
      const char *amp = strchr(val, '&');
      size_t vlen = amp ? (size_t)(amp - val) : strlen(val);
      url_decode(dst, dst_sz, val, vlen);
      return;
    }
    const char *next = strchr(p, '&');
    p = next ? next + 1 : NULL;
  }
}

static esp_err_t portal_index_get(httpd_req_t *req) {
  char *page = malloc(2048);
  if (!page)
    return httpd_resp_send_500(req);
  snprintf(page, 2048, PORTAL_HTML_FMT, s_cfg.token, s_cfg.ssid, s_cfg.pass,
           s_cfg.url, s_cfg.token);
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  httpd_resp_sendstr(req, page);
  free(page);
  return ESP_OK;
}

static esp_err_t portal_redirect(httpd_req_t *req) {
  httpd_resp_set_status(req, "302 Found");
  httpd_resp_set_hdr(req, "Location", "http://192.168.4.1/");
  httpd_resp_send(req, NULL, 0);
  return ESP_OK;
}

static void stop_qr_ap(void);

static esp_err_t portal_save_post(httpd_req_t *req) {
  char body[512] = {0};
  int got = httpd_req_recv(req, body, sizeof(body) - 1);
  if (got <= 0)
    return httpd_resp_send_500(req);
  body[got] = '\0';

  char ssid[33] = {0}, pass[65] = {0}, url[128] = {0}, token[32] = {0};
  parse_form_field(body, "ssid", ssid, sizeof(ssid));
  parse_form_field(body, "pass", pass, sizeof(pass));
  parse_form_field(body, "url", url, sizeof(url));
  parse_form_field(body, "token", token, sizeof(token));

  if (ssid[0])
    snprintf(s_cfg.ssid, sizeof(s_cfg.ssid), "%s", ssid);
  snprintf(s_cfg.pass, sizeof(s_cfg.pass), "%s", pass);
  if (url[0]) {
    size_t ulen = strlen(url);
    while (ulen > 1 && url[ulen - 1] == '/')
      url[--ulen] = '\0';
    snprintf(s_cfg.url, sizeof(s_cfg.url), "%s", url);
  }
  if (token[0])
    snprintf(s_cfg.token, sizeof(s_cfg.token), "%s", token);
  save_nvs_cfg();

  httpd_resp_set_type(req, "text/html; charset=utf-8");
  httpd_resp_sendstr(
      req, "<!doctype html><body style='font-family:sans-serif;background:#0f172a;"
           "color:#f8fafc;padding:32px;text-align:center'>"
           "<h2>Saved!</h2><p>StopWatch is syncing now. You can close this page.</p>"
           "</body>");
  s_auto_sync_after_save = true;
  return ESP_OK;
}

static void sync_dns_task(void *arg) {
  (void)arg;
  int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
  if (sock < 0) {
    s_dns_alive = false;
    vTaskDelete(NULL);
    return;
  }
  struct sockaddr_in addr = {
      .sin_family = AF_INET,
      .sin_port = htons(SYNC_DNS_PORT),
      .sin_addr.s_addr = htonl(INADDR_ANY),
  };
  if (bind(sock, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    close(sock);
    s_dns_alive = false;
    vTaskDelete(NULL);
    return;
  }
  struct timeval tv = {.tv_sec = 0, .tv_usec = 250000};
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

  uint8_t buf[512];
  while (s_dns_run) {
    struct sockaddr_in src;
    socklen_t slen = sizeof(src);
    int n = recvfrom(sock, buf, sizeof(buf) - 16, 0, (struct sockaddr *)&src,
                     &slen);
    if (n < 12)
      continue;
    buf[2] = 0x81;
    buf[3] = 0x80;
    buf[6] = 0x00;
    buf[7] = 0x01;
    buf[8] = buf[9] = buf[10] = buf[11] = 0;
    uint8_t ans[16] = {0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
                       0x00, 0x3c, 0x00, 0x04, 192,  168,  4,    1};
    memcpy(buf + n, ans, sizeof(ans));
    sendto(sock, buf, n + sizeof(ans), 0, (struct sockaddr *)&src, slen);
  }
  close(sock);
  s_dns_alive = false;
  vTaskDelete(NULL);
}

static void start_qr_ap(void) {
  if (s_qr_active)
    return;
  live2d_chars_stop_ap();
  if (ensure_wifi_inited() != ESP_OK) {
    publish_state("error", "Wi-Fi init failed", "");
    return;
  }
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
  snprintf(s_ap_ssid, sizeof(s_ap_ssid), "StopWatch-%02X%02X", mac[4], mac[5]);
  snprintf(s_ap_pass, sizeof(s_ap_pass), "sw%02x%02x%02x", mac[3], mac[4],
           mac[5]);

  wifi_config_t ap_cfg = {0};
  size_t ap_slen = strnlen(s_ap_ssid, sizeof(ap_cfg.ap.ssid));
  memcpy(ap_cfg.ap.ssid, s_ap_ssid, ap_slen);
  ap_cfg.ap.ssid_len = (uint8_t)ap_slen;
  size_t ap_plen = strnlen(s_ap_pass, sizeof(s_ap_pass));
  memcpy(ap_cfg.ap.password, s_ap_pass, ap_plen);
  ap_cfg.ap.channel = 6;
  ap_cfg.ap.max_connection = 2;
  ap_cfg.ap.authmode = WIFI_AUTH_WPA2_PSK;

  esp_wifi_stop();
  esp_wifi_set_mode(WIFI_MODE_AP);
  esp_wifi_set_config(WIFI_IF_AP, &ap_cfg);
  esp_wifi_start();

  httpd_config_t hcfg = HTTPD_DEFAULT_CONFIG();
  hcfg.max_uri_handlers = 6;
  hcfg.stack_size = 5120;
  if (httpd_start(&s_httpd, &hcfg) == ESP_OK) {
    const httpd_uri_t uris[] = {
        {.uri = "/", .method = HTTP_GET, .handler = portal_index_get},
        {.uri = "/save", .method = HTTP_POST, .handler = portal_save_post},
        {.uri = "/generate_204", .method = HTTP_GET, .handler = portal_redirect},
        {.uri = "/hotspot-detect.html",
         .method = HTTP_GET,
         .handler = portal_redirect},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
      httpd_register_uri_handler(s_httpd, &uris[i]);
  }

  s_dns_run = true;
  s_dns_alive = true;
  xTaskCreatePinnedToCore(sync_dns_task, "sync_dns", 3072, NULL, 3, NULL, 0);

  s_qr_active = true;
  char qr[96];
  snprintf(qr, sizeof(qr), "WIFI:T:WPA;S:%s;P:%s;;", s_ap_ssid, s_ap_pass);
  char msg[96];
  snprintf(msg, sizeof(msg), "Scan QR -> %s (192.168.4.1)", s_ap_ssid);
  publish_state("wifi_qr", msg, qr);
  ESP_LOGI(TAG, "QR Wi-Fi portal active: %s", qr);
}

static void stop_qr_ap(void) {
  if (!s_qr_active)
    return;
  s_dns_run = false;
  for (int i = 0; i < 20 && s_dns_alive; i++)
    vTaskDelay(pdMS_TO_TICKS(25));
  if (s_httpd) {
    httpd_stop(s_httpd);
    s_httpd = NULL;
  }
  esp_wifi_stop();
  s_qr_active = false;
}

/* ---- Pull-on-Demand STA Sync Worker ---- */

static uint8_t *http_get_buffer(const char *url, size_t max_bytes,
                                size_t *out_len) {
  *out_len = 0;
  esp_http_client_config_t cfg = {
      .url = url,
      .timeout_ms = 12000,
      .buffer_size = 2048,
  };
  esp_http_client_handle_t cli = esp_http_client_init(&cfg);
  if (!cli)
    return NULL;
  if (esp_http_client_open(cli, 0) != ESP_OK) {
    esp_http_client_cleanup(cli);
    return NULL;
  }
  int64_t content_len = esp_http_client_fetch_headers(cli);
  int status = esp_http_client_get_status_code(cli);
  if (status != 200 || (content_len > 0 && (size_t)content_len > max_bytes)) {
    esp_http_client_close(cli);
    esp_http_client_cleanup(cli);
    return NULL;
  }

  size_t cap = content_len > 0 ? (size_t)content_len : 4096;
  uint8_t *buf =
      heap_caps_malloc(cap + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!buf) {
    esp_http_client_close(cli);
    esp_http_client_cleanup(cli);
    return NULL;
  }
  size_t used = 0;
  for (;;) {
    if (s_cancel) {
      heap_caps_free(buf);
      esp_http_client_close(cli);
      esp_http_client_cleanup(cli);
      return NULL;
    }
    if (used + 1024 > cap) {
      size_t ncap = cap * 2;
      if (ncap > max_bytes)
        ncap = max_bytes;
      if (used >= ncap) {
        heap_caps_free(buf);
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        return NULL;
      }
      uint8_t *nbuf =
          heap_caps_realloc(buf, ncap + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
      if (!nbuf) {
        heap_caps_free(buf);
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        return NULL;
      }
      buf = nbuf;
      cap = ncap;
    }
    int r = esp_http_client_read(cli, (char *)buf + used, (int)(cap - used));
    if (r < 0) {
      heap_caps_free(buf);
      esp_http_client_close(cli);
      esp_http_client_cleanup(cli);
      return NULL;
    }
    if (r == 0)
      break;
    used += (size_t)r;
  }
  buf[used] = '\0';
  esp_http_client_close(cli);
  esp_http_client_cleanup(cli);
  *out_len = used;
  return buf;
}

static bool validate_pack_buf(const char *kind, const uint8_t *buf,
                              size_t len) {
  if (!buf || len < 64)
    return false;
  uint32_t magic = rd_u32(buf);
  if (strcmp(kind, "motion") == 0) {
    if (magic != MOTP_MAGIC)
      return false;
    uint32_t plen = rd_u32(buf + 8);
    uint32_t crc = rd_u32(buf + 12);
    return 64U + plen <= len &&
           esp_rom_crc32_le(0, buf + 64U, plen) == crc;
  }
  if (strcmp(kind, "scene") == 0) {
    if (magic != SCNP_MAGIC)
      return false;
    uint32_t b_len = rd_u32(buf + 16);
    uint32_t f_len = rd_u32(buf + 28);
    uint32_t crc = rd_u32(buf + 32);
    return 64U + b_len + f_len <= len &&
           esp_rom_crc32_le(0, buf + 64U, b_len + f_len) == crc;
  }
  if (strcmp(kind, "character") == 0) {
    if (magic != L2D_MAGIC)
      return false;
    uint32_t total = rd_u32(buf + 8);
    uint32_t crc = rd_u32(buf + 12);
    return total <= len && total > 64U &&
           esp_rom_crc32_le(0, buf + 16U, total - 16U) == crc;
  }
  return false;
}

/* Zero-dependency JSON string extractor for `manifest.json`. */
static bool json_get_str(const char *start, const char *end, const char *key,
                         char *out, size_t out_sz) {
  out[0] = '\0';
  char needle[40];
  snprintf(needle, sizeof(needle), "\"%s\"", key);
  size_t nlen = strlen(needle);
  const char *p = start;
  while (p < end) {
    const char *hit = strstr(p, needle);
    if (!hit || hit >= end)
      return false;
    const char *q = hit + nlen;
    while (q < end && (*q == ' ' || *q == '\t' || *q == '\r' || *q == '\n'))
      q++;
    if (q < end && *q == ':') {
      q++;
      while (q < end && (*q == ' ' || *q == '\t' || *q == '\r' || *q == '\n'))
        q++;
      if (q < end && *q == '"') {
        q++;
        size_t o = 0;
        while (q < end && *q != '"') {
          if (*q == '\\' && q + 1 < end)
            q++;
          if (o + 1 < out_sz)
            out[o++] = *q;
          q++;
        }
        out[o] = '\0';
        return true;
      }
    }
    p = hit + nlen;
  }
  return false;
}

static bool sidecar_matches_sha(const char *sha_path, const char *sha) {
  if (!sha || !sha[0])
    return false;
  FILE *f = fopen(sha_path, "r");
  if (!f)
    return false;
  char cur[72] = {0};
  bool ok = (fgets(cur, sizeof(cur), f) != NULL);
  fclose(f);
  if (!ok)
    return false;
  size_t l = strlen(cur);
  while (l > 0 && (cur[l - 1] == '\n' || cur[l - 1] == '\r'))
    cur[--l] = '\0';
  return strcmp(cur, sha) == 0;
}

static void sync_worker_task(void *arg) {
  (void)arg;
  s_busy = true;
  s_cancel = false;

  stop_qr_ap();
  live2d_chars_stop_ap();

  if (!s_cfg.ssid[0] || !s_cfg.url[0]) {
    publish_state("error", "Set Wi-Fi & server URL via QR", "");
    s_busy = false;
    vTaskDelete(NULL);
    return;
  }

  char msg[96];
  snprintf(msg, sizeof(msg), "Joining %s...", s_cfg.ssid);
  publish_state("connecting", msg, "");

  if (ensure_wifi_inited() != ESP_OK) {
    publish_state("error", "Wi-Fi init failed", "");
    goto done;
  }

  xEventGroupClearBits(s_wifi_ev, WIFI_CONNECTED_BIT | WIFI_FAIL_BIT);
  wifi_config_t sta_cfg = {0};
  size_t sta_slen = strnlen(s_cfg.ssid, sizeof(sta_cfg.sta.ssid));
  memcpy(sta_cfg.sta.ssid, s_cfg.ssid, sta_slen);
  size_t sta_plen = strnlen(s_cfg.pass, sizeof(sta_cfg.sta.password));
  memcpy(sta_cfg.sta.password, s_cfg.pass, sta_plen);
  sta_cfg.sta.threshold.authmode =
      s_cfg.pass[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;

  esp_wifi_stop();
  esp_wifi_set_mode(WIFI_MODE_STA);
  esp_wifi_set_config(WIFI_IF_STA, &sta_cfg);
  esp_wifi_start();

  EventBits_t bits = xEventGroupWaitBits(
      s_wifi_ev, WIFI_CONNECTED_BIT | WIFI_FAIL_BIT, pdTRUE, pdFALSE,
      pdMS_TO_TICKS(12000));
  if (!(bits & WIFI_CONNECTED_BIT) || s_cancel) {
    publish_state("error", s_cancel ? "Sync cancelled" : "Wi-Fi connect timeout",
                  "");
    goto done_wifi;
  }

  publish_state("downloading", "Fetching queue manifest...", "");
  char manifest_url[256];
  snprintf(manifest_url, sizeof(manifest_url), "%s/api/device/%s/manifest.json",
           s_cfg.url, s_cfg.token);

  size_t mlen = 0;
  uint8_t *mbuf = http_get_buffer(manifest_url, MAX_MANIFEST_BYTES, &mlen);
  if (!mbuf) {
    publish_state("error", "Cannot reach sync server", "");
    goto done_wifi;
  }

  const char *m_str = (const char *)mbuf;
  const char *m_end = m_str + mlen;

  char active_char[32] = {0};
  char active_scene[32] = {0};
  const char *act_key = strstr(m_str, "\"active\"");
  if (act_key && act_key < m_end) {
    const char *ab = strchr(act_key, '{');
    const char *ae = ab ? strchr(ab, '}') : NULL;
    if (ab && ae && ae <= m_end) {
      json_get_str(ab, ae, "character", active_char, sizeof(active_char));
      json_get_str(ab, ae, "scene", active_scene, sizeof(active_scene));
    }
  }

  int downloaded = 0;
  int skipped = 0;
  int failed = 0;
  const char *packs_key = strstr(m_str, "\"packs\"");
  const char *arr_b = packs_key ? strchr(packs_key, '[') : NULL;
  const char *arr_e = arr_b ? strchr(arr_b, ']') : NULL;
  if (arr_b && arr_e && arr_e <= m_end && live2d_chars_storage_ready()) {
    int idx = 0;
    const char *cur = arr_b;
    while (cur < arr_e && !s_cancel) {
      const char *ob = strchr(cur, '{');
      if (!ob || ob >= arr_e)
        break;
      const char *oe = strchr(ob, '}');
      if (!oe || oe > arr_e)
        break;
      cur = oe + 1;
      idx++;

      char kind[24] = {0}, file[64] = {0}, purl[160] = {0}, sha[72] = {0};
      json_get_str(ob, oe, "kind", kind, sizeof(kind));
      json_get_str(ob, oe, "file", file, sizeof(file));
      json_get_str(ob, oe, "url", purl, sizeof(purl));
      json_get_str(ob, oe, "sha256", sha, sizeof(sha));
      if (!kind[0] || !file[0] || !purl[0])
        continue;
      if (strstr(file, "..") || strchr(file, '/'))
        continue;

      const char *dir = NULL;
      if (strcmp(kind, "character") == 0)
        dir = "/spiflash/chars";
      else if (strcmp(kind, "scene") == 0)
        dir = "/spiflash/scenes";
      else if (strcmp(kind, "motion") == 0)
        dir = "/spiflash/motions";
      else
        continue;

      char dest[160], tmp_path[176], sha_path[176];
      snprintf(dest, sizeof(dest), "%s/%s", dir, file);
      snprintf(tmp_path, sizeof(tmp_path), "%s.tmp", dest);
      snprintf(sha_path, sizeof(sha_path), "%s.sha", dest);

      struct stat st;
      if (stat(dest, &st) == 0 && sidecar_matches_sha(sha_path, sha)) {
        skipped++;
        continue;
      }

      snprintf(msg, sizeof(msg), "Downloading %s (#%d)...", file, idx);
      publish_state("downloading", msg, "");

      char full_url[256];
      if (strncmp(purl, "http://", 7) == 0 ||
          strncmp(purl, "https://", 8) == 0) {
        snprintf(full_url, sizeof(full_url), "%s", purl);
      } else {
        snprintf(full_url, sizeof(full_url), "%s%s", s_cfg.url, purl);
      }

      size_t plen = 0;
      uint8_t *pbuf = http_get_buffer(full_url, MAX_DOWNLOAD_BYTES, &plen);
      if (!pbuf || !validate_pack_buf(kind, pbuf, plen)) {
        if (pbuf)
          heap_caps_free(pbuf);
        failed++;
        continue;
      }

      FILE *f = fopen(tmp_path, "wb");
      if (f) {
        size_t wr = fwrite(pbuf, 1, plen, f);
        fclose(f);
        if (wr == plen) {
          unlink(dest);
          if (rename(tmp_path, dest) == 0) {
            if (sha[0]) {
              FILE *sf = fopen(sha_path, "w");
              if (sf) {
                fputs(sha, sf);
                fclose(sf);
              }
            }
            downloaded++;
          } else {
            unlink(tmp_path);
            failed++;
          }
        } else {
          unlink(tmp_path);
          failed++;
        }
      } else {
        failed++;
      }
      heap_caps_free(pbuf);
    }
  }
  heap_caps_free(mbuf);

  if (downloaded > 0 || active_char[0] || active_scene[0]) {
    live2d_chars_request_reload(active_char, active_scene);
  }

  if (failed > 0) {
    snprintf(msg, sizeof(msg), "Synced %d, %d failed", downloaded, failed);
    publish_state("error", msg, "");
  } else if (downloaded > 0) {
    snprintf(msg, sizeof(msg), "Synced %d pack%s!", downloaded,
             downloaded == 1 ? "" : "s");
    publish_state("ok", msg, "");
  } else {
    snprintf(msg, sizeof(msg), "Up to date (%d cached)", skipped);
    publish_state("ok", msg, "");
  }

done_wifi:
  /* Always power down Wi-Fi immediately after Pull-on-Demand Sync! */
  esp_wifi_disconnect();
  esp_wifi_stop();
  ESP_LOGI(TAG, "Pull-on-Demand Sync finished; Wi-Fi powered off");
done:
  s_busy = false;
  vTaskDelete(NULL);
}

static void trigger_sync_now(void) {
  if (s_busy)
    return;
  if (!s_cfg.ssid[0] || !s_cfg.url[0]) {
    start_qr_ap();
    return;
  }
  xTaskCreatePinnedToCore(sync_worker_task, "l2d_sync", 8192, NULL, 3, NULL, 0);
}

esp_err_t live2d_sync_init(void) {
  load_nvs_cfg();
  publish_state("idle",
                s_cfg.ssid[0] ? "Tap Sync to pull updates"
                              : "Scan Wi-Fi QR to link server",
                "");
  ESP_LOGI(TAG, "sync ready (token=%s, wifi=%s)", s_cfg.token,
           s_cfg.ssid[0] ? s_cfg.ssid : "unconfigured");
  return ESP_OK;
}

static void save_and_sync_internal(void *arg) {
  (void)arg;
  stop_qr_ap();
  trigger_sync_now();
}

void live2d_sync_before_frame(void) {
  if (s_auto_sync_after_save) {
    s_auto_sync_after_save = false;
    m5_pocket_app_run_internal(save_and_sync_internal, NULL);
  }
}

bool live2d_sync_handle_request(m5_pocket_app *app,
                                const m5_pocket_request *request) {
  (void)app;
  if (!request || !request->name || request->name_length != 4 ||
      strncmp(request->name, "sync", 4) != 0) {
    return false;
  }

  const char *sub = request->text + 4;
  while (*sub == ' ')
    sub++;

  if (strncmp(sub, "wifi_qr", 7) == 0) {
    start_qr_ap();
    return true;
  }
  if (strncmp(sub, "now", 3) == 0) {
    trigger_sync_now();
    return true;
  }
  if (strncmp(sub, "cancel", 6) == 0) {
    s_cancel = true;
    stop_qr_ap();
    publish_state("idle", "Ready", "");
    return true;
  }
  return true;
}
