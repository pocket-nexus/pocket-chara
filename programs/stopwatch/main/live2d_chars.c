/*
 * SPDX-License-Identifier: MIT
 *
 * Dynamic `.l2d.pak` v1 character pack loader + on-demand SoftAP upload server
 * for M5Stack StopWatch (ESP32-S3) and Tab5 (ESP32-P4).
 */
#include "live2d_chars.h"

#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_rom_crc.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "pocket/textures.h"
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *TAG = "live2d_chars";

#ifndef L2D_BASE_PATH
#define BASE_PATH "/spiflash"
#else
#define BASE_PATH L2D_BASE_PATH
#endif
#define CHARS_DIR BASE_PATH "/chars"
#define SCENES_DIR BASE_PATH "/scenes"
#define MOTIONS_DIR BASE_PATH "/motions"
#define ACTIVE_FILE CHARS_DIR "/active.txt"

#define L2D_PAK_MAGIC 0x5044324CU /* 'L2DP' LE */
#define MOTP_MAGIC 0x50544F4DU    /* 'MOTP' LE */
#define SCNP_MAGIC 0x504E4353U    /* 'SCNP' LE */
#define L2D_PAK_VERSION 1U
#define L2D_PAK_VERSION_V2 2U
#define L2D_PAK_HEADER_SIZE 64U
#define L2D_PAK_RIG_FLOATS 24U
#define L2D_PAK_RIG_BYTES (L2D_PAK_RIG_FLOATS * 4U)
#define L2D_LAYER_DESC_BYTES 64U
#define L2D_BRIDGE_DESC_FLOATS 16U
#define L2D_LAYER_COUNT 12U
#define L2D_MAX_LAYERS 16U
#define L2D_TEX_SLOT_COUNT 24U
#define MAX_CHARS 12
#define MAX_SCENES 12
#define MAX_MOTIONS 16
#define MAX_PAK_BYTES (1800 * 1024)
#define MAX_MOT_BYTES (128 * 1024)
#define AP_SSID_PREFIX "M5StopWatch-L2D"
#define AP_URL "http://192.168.4.1"
#define DNS_PORT 53

extern const char upload_html_start[] __asm__("_binary_live2d_upload_ap_html_start");
extern const char upload_html_end[] __asm__("_binary_live2d_upload_ap_html_end");

typedef struct {
  bool builtin;
  char id[24];
  char name[24];
  char file[48];
  uint32_t bytes;
} char_entry_t;

static SemaphoreHandle_t s_lock;
static wl_handle_t s_wl = WL_INVALID_HANDLE;
static bool s_storage_ready;

static char_entry_t s_chars[MAX_CHARS];
static int s_char_count = 1;
static int s_active_idx = 0;
static volatile bool s_switch_pending = true;
static uint32_t s_char_gen = 0;

/* External character texture handles currently uploaded into PocketJS. */
static int32_t s_ext_handles[L2D_TEX_SLOT_COUNT];

/* Dynamic `.scene.pak` & `.mot.pak` state. */
typedef struct {
  char name[24];
  char file[48];
} scene_entry_t;

typedef struct {
  char id[32];
  char file[48];
} motion_entry_t;

static scene_entry_t s_scenes[MAX_SCENES];
static int s_scene_count = 0;
static int s_active_scene_idx = -1; /* -1 = built-in scene */
static volatile bool s_scene_pending = false;
static uint32_t s_scene_gen = 0;
static int32_t s_scene_bg_tex = -1;
static int32_t s_scene_fg_tex = -1;

static motion_entry_t s_motions[MAX_MOTIONS];
static int s_motion_count = 0;
static volatile bool s_motions_pending = true;

/* On-demand SoftAP state (stopped during normal Live2D rendering to save SRAM). */
static bool s_ap_active;
static bool s_wifi_inited;
static esp_netif_t *s_ap_netif;
static httpd_handle_t s_httpd;
static volatile bool s_dns_run;
static volatile bool s_dns_alive;
static char s_ap_ssid[33];

static uint16_t rd_u16(const uint8_t *p) {
  return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static uint32_t rd_u32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static float rd_f32(const uint8_t *p) {
  float v = 0.0f;
  memcpy(&v, p, sizeof(v));
  return v;
}

static size_t align4(size_t n) { return (n + 3U) & ~3U; }

static bool validate_pak_bytes(const uint8_t *buf, size_t len, char out_id[24],
                               char out_name[24]) {
  if (!buf || len < L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4U)
    return false;
  if (rd_u32(buf) != L2D_PAK_MAGIC)
    return false;
  uint16_t ver = rd_u16(buf + 4);
  if (ver != L2D_PAK_VERSION && ver != L2D_PAK_VERSION_V2)
    return false;
  uint32_t total = rd_u32(buf + 8);
  uint32_t expected_crc = rd_u32(buf + 12);
  if (total > len || total < L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4U)
    return false;
  uint32_t actual_crc = esp_rom_crc32_le(0, buf + 16, total - 16);
  if (actual_crc != expected_crc)
    return false;
  if (out_id) {
    memcpy(out_id, buf + 16, 23);
    out_id[23] = '\0';
  }
  if (out_name) {
    memcpy(out_name, buf + 40, 23);
    out_name[23] = '\0';
  }
  return true;
}

static bool has_pak_suffix(const char *name) {
  size_t len = strlen(name);
  return len > 8 && strcasecmp(name + len - 8, ".l2d.pak") == 0;
}

static bool safe_filename(const char *raw, char out[48]) {
  if (!raw || !raw[0])
    return false;
  size_t j = 0;
  for (size_t i = 0; raw[i] && j < 47; i++) {
    unsigned char c = (unsigned char)raw[i];
    if (isalnum(c) || c == '_' || c == '-' || c == '.') {
      if (c == '.' && j > 0 && out[j - 1] == '.')
        continue;
      out[j++] = (char)c;
    }
  }
  out[j] = '\0';
  if (j < 9 || out[0] == '.' || !has_pak_suffix(out))
    return false;
  return true;
}

static void save_active_id_locked(void) {
  if (!s_storage_ready)
    return;
  FILE *f = fopen(ACTIVE_FILE, "w");
  if (!f)
    return;
  fprintf(f, "%s\n", s_chars[s_active_idx].id);
  fclose(f);
}

static int cmp_char_entry(const void *a, const void *b) {
  const char_entry_t *ca = (const char_entry_t *)a;
  const char_entry_t *cb = (const char_entry_t *)b;
  return strcasecmp(ca->file, cb->file);
}

/* Scan `.l2d.pak` files in `/spiflash/chars`. Must be called on an internal-RAM stack! */
static void scan_chars_locked(const char *prefer_id) {
  memset(s_chars, 0, sizeof(s_chars));
  s_chars[0].builtin = true;
  strncpy(s_chars[0].id, "mika", sizeof(s_chars[0].id) - 1);
  strncpy(s_chars[0].name, "Mika", sizeof(s_chars[0].name) - 1);
  s_char_count = 1;

  if (s_storage_ready) {
    DIR *dir = opendir(CHARS_DIR);
    if (dir) {
      struct dirent *ent;
      while ((ent = readdir(dir)) != NULL && s_char_count < MAX_CHARS) {
        if (!has_pak_suffix(ent->d_name))
          continue;
        char full[256];
        snprintf(full, sizeof(full), "%s/%s", CHARS_DIR, ent->d_name);
        struct stat st;
        if (stat(full, &st) != 0 || st.st_size < (off_t)(L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4))
          continue;
        FILE *f = fopen(full, "rb");
        if (!f)
          continue;
        uint8_t hdr[L2D_PAK_HEADER_SIZE];
        size_t got = fread(hdr, 1, sizeof(hdr), f);
        fclose(f);
        uint16_t hdr_ver = rd_u16(hdr + 4);
        if (got != sizeof(hdr) || rd_u32(hdr) != L2D_PAK_MAGIC ||
            (hdr_ver != L2D_PAK_VERSION && hdr_ver != L2D_PAK_VERSION_V2))
          continue;

        char_entry_t *ce = &s_chars[s_char_count++];
        ce->builtin = false;
        memcpy(ce->id, hdr + 16, 23);
        ce->id[23] = '\0';
        memcpy(ce->name, hdr + 40, 23);
        ce->name[23] = '\0';
        if (!ce->name[0])
          memcpy(ce->name, ce->id, sizeof(ce->name));
        snprintf(ce->file, sizeof(ce->file), "%.*s", (int)(sizeof(ce->file) - 1),
                 ent->d_name);
        ce->bytes = (uint32_t)st.st_size;
      }
      closedir(dir);
    }
    if (s_char_count > 2) {
      qsort(&s_chars[1], (size_t)(s_char_count - 1), sizeof(char_entry_t),
            cmp_char_entry);
    }
  }

  int chosen = 0;
  if (prefer_id && prefer_id[0]) {
    for (int i = 0; i < s_char_count; i++) {
      if (strcmp(s_chars[i].id, prefer_id) == 0) {
        chosen = i;
        break;
      }
    }
  } else if (s_active_idx >= 0 && s_active_idx < s_char_count) {
    chosen = s_active_idx;
  }
  s_active_idx = chosen;
}

static void scan_scenes_and_motions_locked(const char *select_scene) {
  s_scene_count = 0;
  s_motion_count = 0;
  if (!s_storage_ready)
    return;

  DIR *sd = opendir(SCENES_DIR);
  if (sd) {
    struct dirent *ent;
    while ((ent = readdir(sd)) != NULL && s_scene_count < MAX_SCENES) {
      size_t nlen = strlen(ent->d_name);
      if (nlen < 11 || strcasecmp(ent->d_name + nlen - 10, ".scene.pak") != 0)
        continue;
      char full[256];
      snprintf(full, sizeof(full), "%s/%s", SCENES_DIR, ent->d_name);
      FILE *f = fopen(full, "rb");
      if (!f)
        continue;
      uint8_t hdr[64];
      size_t got = fread(hdr, 1, sizeof(hdr), f);
      fclose(f);
      if (got != sizeof(hdr) || rd_u32(hdr) != SCNP_MAGIC ||
          rd_u16(hdr + 4) != 1U)
        continue;
      scene_entry_t *se = &s_scenes[s_scene_count++];
      memset(se, 0, sizeof(*se));
      snprintf(se->file, sizeof(se->file), "%.*s", (int)(sizeof(se->file) - 1),
               ent->d_name);
      memcpy(se->name, hdr + 36, 23);
      se->name[23] = '\0';
      if (!se->name[0])
        snprintf(se->name, sizeof(se->name), "Scene %d", s_scene_count);
    }
    closedir(sd);
  }

  if (select_scene && select_scene[0]) {
    s_active_scene_idx = -1;
    for (int i = 0; i < s_scene_count; i++) {
      if (strcasecmp(s_scenes[i].name, select_scene) == 0 ||
          strcasecmp(s_scenes[i].file, select_scene) == 0) {
        s_active_scene_idx = i;
        break;
      }
    }
    s_scene_pending = true;
  } else if (s_active_scene_idx >= s_scene_count) {
    s_active_scene_idx = -1;
    s_scene_pending = true;
  }

  DIR *md = opendir(MOTIONS_DIR);
  if (md) {
    struct dirent *ent;
    while ((ent = readdir(md)) != NULL && s_motion_count < MAX_MOTIONS) {
      size_t nlen = strlen(ent->d_name);
      if (nlen < 9 || strcasecmp(ent->d_name + nlen - 8, ".mot.pak") != 0)
        continue;
      char full[256];
      snprintf(full, sizeof(full), "%s/%s", MOTIONS_DIR, ent->d_name);
      FILE *f = fopen(full, "rb");
      if (!f)
        continue;
      uint8_t hdr[64];
      size_t got = fread(hdr, 1, sizeof(hdr), f);
      fclose(f);
      if (got != sizeof(hdr) || rd_u32(hdr) != MOTP_MAGIC ||
          rd_u16(hdr + 4) != 1U)
        continue;
      motion_entry_t *me = &s_motions[s_motion_count++];
      memset(me, 0, sizeof(*me));
      snprintf(me->file, sizeof(me->file), "%.*s", (int)(sizeof(me->file) - 1),
               ent->d_name);
      memcpy(me->id, hdr + 16, 31);
      me->id[31] = '\0';
    }
    closedir(md);
  }
}

static void auto_match_scene_for_char_locked(void) {
  if (s_scene_count <= 0)
    return;
  const char *cid = (s_active_idx >= 0 && s_active_idx < s_char_count)
                        ? s_chars[s_active_idx].id
                        : "";
  size_t clen = strlen(cid);
  int matched = -1;
  if (clen > 0) {
    for (int i = 0; i < s_scene_count; i++) {
      if (strncasecmp(s_scenes[i].file, cid, clen) == 0 &&
          (s_scenes[i].file[clen] == '-' || s_scenes[i].file[clen] == '_' ||
           s_scenes[i].file[clen] == '.')) {
        matched = i;
        break;
      }
    }
  }
  s_active_scene_idx = matched;
  s_scene_pending = true;
}

esp_err_t live2d_chars_init(void) {
  if (!s_lock)
    s_lock = xSemaphoreCreateMutex();
  for (unsigned i = 0; i < L2D_TEX_SLOT_COUNT; i++)
    s_ext_handles[i] = -1;

  /* Reuse `/spiflash` if already mounted by stopwatch_services/badge.c. */
  DIR *probe = opendir(BASE_PATH);
  if (probe) {
    closedir(probe);
    s_storage_ready = true;
  } else {
    const esp_vfs_fat_mount_config_t cfg = {
        .format_if_mount_failed = true,
        .max_files = 4,
        .allocation_unit_size = CONFIG_WL_SECTOR_SIZE,
    };
    esp_err_t err = esp_vfs_fat_spiflash_mount_rw_wl(BASE_PATH, "storage", &cfg,
                                                     &s_wl);
    if (err == ESP_OK) {
      s_storage_ready = true;
    } else {
      ESP_LOGW(TAG, "storage FAT mount failed (%s); using built-in Mika only",
               esp_err_to_name(err));
      s_storage_ready = false;
    }
  }

  char saved_id[24] = {0};
  if (s_storage_ready) {
    mkdir(CHARS_DIR, 0775);
    mkdir(SCENES_DIR, 0775);
    mkdir(MOTIONS_DIR, 0775);
    FILE *f = fopen(ACTIVE_FILE, "r");
    if (f) {
      if (fgets(saved_id, sizeof(saved_id), f)) {
        size_t l = strlen(saved_id);
        while (l > 0 && (saved_id[l - 1] == '\n' || saved_id[l - 1] == '\r'))
          saved_id[--l] = '\0';
      }
      fclose(f);
    }
  }

  xSemaphoreTake(s_lock, portMAX_DELAY);
  scan_chars_locked(saved_id);
  scan_scenes_and_motions_locked(NULL);
  auto_match_scene_for_char_locked();
  s_switch_pending = true;
  s_motions_pending = true;
  s_scene_pending = true;
  xSemaphoreGive(s_lock);

  ESP_LOGI(TAG,
           "discovered %d character(s), %d scene(s), %d motion(s); active=%d (%s)",
           s_char_count, s_scene_count, s_motion_count, s_active_idx,
           s_chars[s_active_idx].name);
  return ESP_OK;
}

typedef struct {
  char path[256];
  uint8_t *buf;
  size_t len;
} read_pak_ctx_t;

static void read_pak_on_internal_stack(void *arg) {
  read_pak_ctx_t *ctx = (read_pak_ctx_t *)arg;
  ctx->buf = NULL;
  ctx->len = 0;
  struct stat st;
  if (stat(ctx->path, &st) != 0 || st.st_size <= 0 ||
      (size_t)st.st_size > MAX_PAK_BYTES) {
    return;
  }
  uint8_t *mem = heap_caps_malloc((size_t)st.st_size,
                                  MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!mem)
    return;
  FILE *f = fopen(ctx->path, "rb");
  if (!f) {
    heap_caps_free(mem);
    return;
  }
  size_t got = fread(mem, 1, (size_t)st.st_size, f);
  fclose(f);
  if (got != (size_t)st.st_size) {
    heap_caps_free(mem);
    return;
  }
  ctx->buf = mem;
  ctx->len = got;
}

static void free_external_textures(pocket_runtime *rt) {
  if (!rt)
    return;
  for (unsigned i = 0; i < L2D_TEX_SLOT_COUNT; i++) {
    if (s_ext_handles[i] >= 0) {
      pocket_texture_free(rt, s_ext_handles[i]);
      s_ext_handles[i] = -1;
    }
  }
}

static bool apply_external_pak(m5_pocket_app *app, const char_entry_t *ce,
                               int idx, int count) {
  pocket_runtime *rt = m5_pocket_app_runtime(app);
  if (!rt)
    return false;

  /* Free previous external character textures BEFORE reading the next `.l2d.pak`
   * into PSRAM so the temporary 160 KB file buffer never overlaps old textures. */
  free_external_textures(rt);

  read_pak_ctx_t rctx = {0};
  snprintf(rctx.path, sizeof(rctx.path), "%s/%s", CHARS_DIR, ce->file);
  if (m5_pocket_app_run_internal(read_pak_on_internal_stack, &rctx) != ESP_OK ||
      !rctx.buf) {
    ESP_LOGE(TAG, "failed to read %s", rctx.path);
    return false;
  }

  char id[24] = {0}, name[24] = {0};
  if (!validate_pak_bytes(rctx.buf, rctx.len, id, name)) {
    ESP_LOGE(TAG, "invalid/corrupted .l2d.pak: %s", rctx.path);
    heap_caps_free(rctx.buf);
    return false;
  }

  const uint8_t *p = rctx.buf;
  const uint16_t pak_ver = rd_u16(p + 4);
  const size_t total = rd_u32(p + 8);
  float rig_floats[L2D_PAK_RIG_FLOATS];
  for (unsigned i = 0; i < L2D_PAK_RIG_FLOATS; i++) {
    rig_floats[i] = rd_f32(p + L2D_PAK_HEADER_SIZE + i * 4U);
  }

  size_t off = L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES;
  uint16_t mesh_count = rd_u16(p + off);
  uint16_t tex_count = rd_u16(p + off + 2);
  off += 4;

  /* Publish each layer's mesh array (`charMesh0..15`) + v2 packed `charLayerDescs`. */
  float mesh_buf[256];
  float desc_buf[L2D_MAX_LAYERS * L2D_BRIDGE_DESC_FLOATS];
  memset(desc_buf, 0, sizeof(desc_buf));
  uint16_t published_layers = 0;

  if (pak_ver == L2D_PAK_VERSION) {
    published_layers = L2D_LAYER_COUNT;
    for (uint16_t m = 0; m < mesh_count; m++) {
      if (off + 24 > total)
        break;
      uint8_t layer_idx = p[off];
      uint8_t tex_slot = p[off + 1];
      uint16_t vc = rd_u16(p + off + 2);
      uint16_t ic = rd_u16(p + off + 4);
      uint16_t full_ic = rd_u16(p + off + 6);
      float b0 = rd_f32(p + off + 8);
      float b1 = rd_f32(p + off + 12);
      float b2 = rd_f32(p + off + 16);
      float b3 = rd_f32(p + off + 20);
      off += 24;

      size_t n_floats = 8U + (size_t)vc * 6U + (size_t)ic + (size_t)full_ic;
      bool fits = layer_idx < L2D_LAYER_COUNT && n_floats <= 256U;
      if (fits) {
        mesh_buf[0] = (float)vc;
        mesh_buf[1] = (float)ic;
        mesh_buf[2] = (float)full_ic;
        mesh_buf[3] = (float)tex_slot;
        mesh_buf[4] = b0;
        mesh_buf[5] = b1;
        mesh_buf[6] = b2;
        mesh_buf[7] = b3;
        size_t k = 8;
        for (unsigned v = 0; v < (unsigned)vc * 6U; v++) {
          mesh_buf[k++] = rd_f32(p + off);
          off += 4;
        }
        for (unsigned i = 0; i < ic; i++) {
          mesh_buf[k++] = (float)rd_u16(p + off);
          off += 2;
        }
        for (unsigned i = 0; i < full_ic; i++) {
          mesh_buf[k++] = (float)rd_u16(p + off);
          off += 2;
        }
        char key[16];
        snprintf(key, sizeof(key), "charMesh%u", (unsigned)layer_idx);
        m5_pocket_bridge_set_array(key, mesh_buf, n_floats);
      } else {
        off += (size_t)vc * 24U + (size_t)ic * 2U + (size_t)full_ic * 2U;
      }
      off = align4(off);
    }
  } else {
    /* `.l2d.pak` v2: 64-byte self-describing LayerDesc per layer (up to 16 layers) */
    for (uint16_t m = 0; m < mesh_count; m++) {
      if (off + L2D_LAYER_DESC_BYTES > total)
        break;
      uint8_t layer_id = p[off];
      uint8_t tex_slot = p[off + 1];
      uint8_t parent = p[off + 2];
      uint8_t deform_mode = p[off + 3];
      uint8_t spring_group = p[off + 4];
      uint8_t opacity_param = p[off + 5];
      uint16_t layer_flags = rd_u16(p + off + 6);
      uint8_t alt0 = p[off + 8];
      uint8_t alt1 = p[off + 9];
      uint8_t alt2 = p[off + 10];
      uint8_t alt3 = p[off + 11];
      uint16_t vc = rd_u16(p + off + 12);
      uint16_t ic = rd_u16(p + off + 14);
      uint16_t full_ic = rd_u16(p + off + 16);
      float b0 = rd_f32(p + off + 20);
      float b1 = rd_f32(p + off + 24);
      float b2 = rd_f32(p + off + 28);
      float b3 = rd_f32(p + off + 32);
      float crown_dz = rd_f32(p + off + 36);
      float tip_dz = rd_f32(p + off + 40);
      float root_y = rd_f32(p + off + 44);
      float param0 = rd_f32(p + off + 48);
      float param1 = rd_f32(p + off + 52);
      float param2 = rd_f32(p + off + 56);
      float param3 = rd_f32(p + off + 60);
      off += L2D_LAYER_DESC_BYTES;

      size_t n_floats = 8U + (size_t)vc * 6U + (size_t)ic + (size_t)full_ic;
      bool fits = published_layers < L2D_MAX_LAYERS && n_floats <= 256U;
      if (fits) {
        size_t d_off = (size_t)published_layers * L2D_BRIDGE_DESC_FLOATS;
        uint32_t alt_packed =
            (uint32_t)alt0 | ((uint32_t)alt1 << 8) | ((uint32_t)alt2 << 16);
        desc_buf[d_off + 0] = (float)layer_id;
        desc_buf[d_off + 1] = (float)tex_slot;
        desc_buf[d_off + 2] = (float)parent;
        desc_buf[d_off + 3] = (float)deform_mode;
        desc_buf[d_off + 4] = (float)spring_group;
        desc_buf[d_off + 5] = (float)opacity_param;
        desc_buf[d_off + 6] = (float)layer_flags;
        desc_buf[d_off + 7] = (float)alt_packed;
        desc_buf[d_off + 8] = (float)alt3;
        desc_buf[d_off + 9] = crown_dz;
        desc_buf[d_off + 10] = tip_dz;
        desc_buf[d_off + 11] = root_y;
        desc_buf[d_off + 12] = param0;
        desc_buf[d_off + 13] = param1;
        desc_buf[d_off + 14] = param2;
        desc_buf[d_off + 15] = param3;

        mesh_buf[0] = (float)vc;
        mesh_buf[1] = (float)ic;
        mesh_buf[2] = (float)full_ic;
        mesh_buf[3] = (float)tex_slot;
        mesh_buf[4] = b0;
        mesh_buf[5] = b1;
        mesh_buf[6] = b2;
        mesh_buf[7] = b3;
        size_t k = 8;
        for (unsigned v = 0; v < (unsigned)vc * 6U; v++) {
          mesh_buf[k++] = rd_f32(p + off);
          off += 4;
        }
        for (unsigned i = 0; i < ic; i++) {
          mesh_buf[k++] = (float)rd_u16(p + off);
          off += 2;
        }
        for (unsigned i = 0; i < full_ic; i++) {
          mesh_buf[k++] = (float)rd_u16(p + off);
          off += 2;
        }
        char key[16];
        snprintf(key, sizeof(key), "charMesh%u", (unsigned)published_layers);
        m5_pocket_bridge_set_array(key, mesh_buf, n_floats);
        published_layers++;
      } else {
        off += (size_t)vc * 24U + (size_t)ic * 2U + (size_t)full_ic * 2U;
      }
      off = align4(off);
    }
  }

  float handle_arr[L2D_TEX_SLOT_COUNT];
  for (unsigned i = 0; i < L2D_TEX_SLOT_COUNT; i++)
    handle_arr[i] = -1.0f;

  for (uint16_t t = 0; t < tex_count; t++) {
    off = align4(off);
    if (off + 16 > total)
      break;
    uint8_t tex_slot = p[off];
    uint8_t psm = p[off + 1];
    uint16_t tw = rd_u16(p + off + 2);
    uint16_t th = rd_u16(p + off + 4);
    uint32_t blen = rd_u32(p + off + 8);
    off += 16;
    if (off + blen > total)
      break;
    if (tex_slot < L2D_TEX_SLOT_COUNT && (psm == 2 || psm == 3 || psm == 5)) {
      int32_t h = pocket_texture_upload(rt, p + off, blen, tw, th, psm);
      if (h >= 0) {
        s_ext_handles[tex_slot] = h;
        handle_arr[tex_slot] = (float)h;
      }
    }
    off += blen;
  }

  heap_caps_free(rctx.buf);

  s_char_gen++;
  m5_pocket_bridge_set_bool("charBuiltin", false);
  m5_pocket_bridge_set_number("charVersion", (double)pak_ver);
  m5_pocket_bridge_set_number("charLayerCount", (double)published_layers);
  if (pak_ver >= L2D_PAK_VERSION_V2 && published_layers > 0) {
    m5_pocket_bridge_set_array("charLayerDescs", desc_buf,
                               (size_t)published_layers * L2D_BRIDGE_DESC_FLOATS);
  }
  m5_pocket_bridge_set_text("charId", id[0] ? id : ce->id);
  m5_pocket_bridge_set_text("charName", name[0] ? name : ce->name);
  m5_pocket_bridge_set_number("charCount", (double)count);
  m5_pocket_bridge_set_number("charIndex", (double)idx);
  m5_pocket_bridge_set_array("charRig", rig_floats, L2D_PAK_RIG_FLOATS);
  m5_pocket_bridge_set_array("charTexHandles", handle_arr, L2D_TEX_SLOT_COUNT);
  m5_pocket_bridge_set_number("charGen", (double)s_char_gen);
  ESP_LOGI(TAG, "loaded external character '%s' v%u (%s, layers=%u, gen=%u)",
           name, (unsigned)pak_ver, ce->file, (unsigned)published_layers,
           (unsigned)s_char_gen);
  return true;
}

static void free_dynamic_scene_textures(pocket_runtime *rt) {
  if (!rt)
    return;
  if (s_scene_bg_tex >= 0) {
    pocket_texture_free(rt, s_scene_bg_tex);
    s_scene_bg_tex = -1;
  }
  if (s_scene_fg_tex >= 0) {
    pocket_texture_free(rt, s_scene_fg_tex);
    s_scene_fg_tex = -1;
  }
}

static void apply_dynamic_scene(m5_pocket_app *app) {
  pocket_runtime *rt = m5_pocket_app_runtime(app);
  if (!rt)
    return;

  xSemaphoreTake(s_lock, portMAX_DELAY);
  int idx = s_active_scene_idx;
  int scount = s_scene_count;
  scene_entry_t se = {0};
  if (idx >= 0 && idx < s_scene_count)
    se = s_scenes[idx];
  xSemaphoreGive(s_lock);

  m5_pocket_bridge_set_number("sceneCount", (double)scount);
  free_dynamic_scene_textures(rt);
  if (idx < 0 || !se.file[0]) {
    s_scene_gen++;
    m5_pocket_bridge_set_number("sceneBgTex", -1.0);
    m5_pocket_bridge_set_number("sceneFgTex", -1.0);
    m5_pocket_bridge_set_text("sceneName", "");
    m5_pocket_bridge_set_number("sceneGen", (double)s_scene_gen);
    return;
  }

  read_pak_ctx_t rctx = {0};
  snprintf(rctx.path, sizeof(rctx.path), "%s/%s", SCENES_DIR, se.file);
  if (m5_pocket_app_run_internal(read_pak_on_internal_stack, &rctx) != ESP_OK ||
      !rctx.buf || rctx.len < 64U) {
    if (rctx.buf)
      heap_caps_free(rctx.buf);
    return;
  }

  const uint8_t *p = rctx.buf;
  uint16_t bg_w = rd_u16(p + 8), bg_h = rd_u16(p + 10), bg_psm = rd_u16(p + 12);
  uint32_t bg_len = rd_u32(p + 16);
  uint16_t fg_w = rd_u16(p + 20), fg_h = rd_u16(p + 22), fg_psm = rd_u16(p + 24);
  uint32_t fg_len = rd_u32(p + 28);
  uint32_t expected_crc = rd_u32(p + 32);

  if (rd_u32(p) == SCNP_MAGIC && rd_u16(p + 4) == 1U &&
      64U + (size_t)bg_len + (size_t)fg_len <= rctx.len) {
    uint32_t actual_crc = esp_rom_crc32_le(0, p + 64U, bg_len + fg_len);
    if (actual_crc == expected_crc) {
      if (bg_len > 0) {
        s_scene_bg_tex =
            pocket_texture_upload(rt, p + 64U, bg_len, bg_w, bg_h, bg_psm);
      }
      if (fg_len > 0) {
        s_scene_fg_tex = pocket_texture_upload(rt, p + 64U + bg_len, fg_len,
                                               fg_w, fg_h, fg_psm);
      }
      s_scene_gen++;
      m5_pocket_bridge_set_number("sceneBgTex", (double)s_scene_bg_tex);
      m5_pocket_bridge_set_number("sceneFgTex", (double)s_scene_fg_tex);
      m5_pocket_bridge_set_text("sceneName", se.name);
      m5_pocket_bridge_set_number("sceneGen", (double)s_scene_gen);
      ESP_LOGI(TAG, "loaded scene '%s' (bg=%d fg=%d gen=%u)", se.name,
               (int)s_scene_bg_tex, (int)s_scene_fg_tex, (unsigned)s_scene_gen);
    } else {
      ESP_LOGW(TAG, "scene CRC mismatch: %s", se.file);
    }
  }
  heap_caps_free(rctx.buf);
}

static void apply_dynamic_motions(m5_pocket_app *app) {
  xSemaphoreTake(s_lock, portMAX_DELAY);
  int count = s_motion_count;
  motion_entry_t list[MAX_MOTIONS];
  if (count > 0)
    memcpy(list, s_motions, (size_t)count * sizeof(motion_entry_t));
  xSemaphoreGive(s_lock);

  int loaded = 0;
  for (int i = 0; i < count; i++) {
    read_pak_ctx_t rctx = {0};
    snprintf(rctx.path, sizeof(rctx.path), "%s/%s", MOTIONS_DIR, list[i].file);
    if (m5_pocket_app_run_internal(read_pak_on_internal_stack, &rctx) !=
            ESP_OK ||
        !rctx.buf) {
      continue;
    }
    if (rctx.len >= 64U && rctx.len <= MAX_MOT_BYTES) {
      const uint8_t *p = rctx.buf;
      uint32_t payload_len = rd_u32(p + 8);
      uint32_t expected_crc = rd_u32(p + 12);
      if (rd_u32(p) == MOTP_MAGIC && rd_u16(p + 4) == 1U &&
          64U + (size_t)payload_len <= rctx.len) {
        uint32_t actual_crc = esp_rom_crc32_le(0, p + 64U, payload_len);
        if (actual_crc == expected_crc) {
          if (m5_pocket_app_eval_oxbc(app, p + 64U, payload_len) == ESP_OK) {
            loaded++;
            ESP_LOGI(TAG, "hot-loaded motion pack '%s' (%u B OXBC)",
                     list[i].id, (unsigned)payload_len);
          }
        } else {
          ESP_LOGW(TAG, "motion CRC mismatch: %s", list[i].file);
        }
      }
    }
    heap_caps_free(rctx.buf);
  }
  m5_pocket_bridge_set_number("motCount", (double)loaded);
}

void live2d_chars_before_frame(m5_pocket_app *app) {
  if (!app)
    return;

  if (s_motions_pending) {
    s_motions_pending = false;
    apply_dynamic_motions(app);
  }

  if (s_scene_pending) {
    s_scene_pending = false;
    apply_dynamic_scene(app);
  }

  if (!s_switch_pending)
    return;
  xSemaphoreTake(s_lock, portMAX_DELAY);
  bool pending = s_switch_pending;
  s_switch_pending = false;
  int idx = s_active_idx;
  int count = s_char_count;
  char_entry_t ce = s_chars[idx];
  xSemaphoreGive(s_lock);

  if (!pending)
    return;

  if (ce.builtin || !apply_external_pak(app, &ce, idx, count)) {
    free_external_textures(m5_pocket_app_runtime(app));
    s_char_gen++;
    m5_pocket_bridge_set_bool("charBuiltin", true);
    m5_pocket_bridge_set_text("charId", "mika");
    m5_pocket_bridge_set_text("charName", "Mika");
    m5_pocket_bridge_set_number("charCount", (double)count);
    m5_pocket_bridge_set_number("charIndex", 0.0);
    m5_pocket_bridge_set_number("charGen", (double)s_char_gen);
    ESP_LOGI(TAG, "switched to built-in character 'Mika' (gen=%u)",
             (unsigned)s_char_gen);
  }
}

/* ---- On-Demand SoftAP + Captive Portal + HTTP Upload Server ---- */

static void dns_task(void *arg) {
  (void)arg;
  int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
  if (sock < 0) {
    s_dns_alive = false;
    vTaskDelete(NULL);
    return;
  }
  struct sockaddr_in addr = {
      .sin_family = AF_INET,
      .sin_port = htons(DNS_PORT),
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
    /* Minimal DNS A-record reply pointing all hostnames to 192.168.4.1 */
    buf[2] = 0x81;
    buf[3] = 0x80;
    buf[6] = 0x00;
    buf[7] = 0x01;
    const uint8_t ans[16] = {0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
                             0x00, 0x1C, 0x00, 0x04, 192,  168,  4,    1};
    memcpy(buf + n, ans, sizeof(ans));
    sendto(sock, buf, (size_t)n + sizeof(ans), 0, (struct sockaddr *)&src,
           slen);
  }
  close(sock);
  s_dns_alive = false;
  vTaskDelete(NULL);
}

static esp_err_t http_index(httpd_req_t *req) {
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  return httpd_resp_send(req, upload_html_start,
                         (ssize_t)(upload_html_end - upload_html_start));
}

static esp_err_t http_redirect(httpd_req_t *req) {
  httpd_resp_set_status(req, "302 Found");
  httpd_resp_set_hdr(req, "Location", AP_URL);
  return httpd_resp_send(req, NULL, 0);
}

static esp_err_t http_list_chars(httpd_req_t *req) {
  char out[1536];
  size_t pos = 0;
  xSemaphoreTake(s_lock, portMAX_DELAY);
  pos += (size_t)snprintf(out + pos, sizeof(out) - pos,
                          "{\"active\":%d,\"maxChars\":%d,\"chars\":[",
                          s_active_idx, MAX_CHARS);
  for (int i = 0; i < s_char_count && pos + 128 < sizeof(out); i++) {
    const char_entry_t *c = &s_chars[i];
    pos += (size_t)snprintf(
        out + pos, sizeof(out) - pos,
        "%s{\"index\":%d,\"builtin\":%s,\"id\":\"%s\",\"name\":\"%s\","
        "\"file\":\"%s\",\"bytes\":%u}",
        i > 0 ? "," : "", i, c->builtin ? "true" : "false", c->id, c->name,
        c->file, (unsigned)c->bytes);
  }
  pos += (size_t)snprintf(out + pos, sizeof(out) - pos, "]}");
  xSemaphoreGive(s_lock);
  httpd_resp_set_type(req, "application/json");
  return httpd_resp_send(req, out, (ssize_t)pos);
}

static esp_err_t http_upload_pak(httpd_req_t *req) {
  if (!s_storage_ready) {
    httpd_resp_set_status(req, "500 Internal Server Error");
    return httpd_resp_sendstr(req, "Storage partition unavailable");
  }
  if (req->content_len <= (int)(L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES) ||
      req->content_len > MAX_PAK_BYTES) {
    httpd_resp_set_status(req, "400 Bad Request");
    return httpd_resp_sendstr(req, "Invalid .l2d.pak size");
  }
  char query[96] = {0}, raw_file[64] = {0}, file[48] = {0};
  if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK) {
    httpd_query_key_value(query, "file", raw_file, sizeof(raw_file));
  }
  if (!safe_filename(raw_file, file)) {
    snprintf(file, sizeof(file), "char_%04u.l2d.pak",
             (unsigned)(esp_timer_get_time() & 0xFFFF));
  }

  uint8_t *buf = heap_caps_malloc((size_t)req->content_len,
                                  MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!buf) {
    httpd_resp_set_status(req, "507 Insufficient Storage");
    return httpd_resp_sendstr(req, "Out of PSRAM");
  }

  int received = 0;
  while (received < req->content_len) {
    int r = httpd_req_recv(req, (char *)buf + received,
                           req->content_len - received);
    if (r <= 0) {
      if (r == HTTPD_SOCK_ERR_TIMEOUT)
        continue;
      heap_caps_free(buf);
      httpd_resp_set_status(req, "408 Request Timeout");
      return httpd_resp_sendstr(req, "Upload interrupted");
    }
    received += r;
  }

  char id[24] = {0}, name[24] = {0};
  if (!validate_pak_bytes(buf, (size_t)received, id, name)) {
    heap_caps_free(buf);
    httpd_resp_set_status(req, "400 Bad Request");
    return httpd_resp_sendstr(req, "Invalid L2DP header or CRC32 mismatch");
  }

  char full[256];
  snprintf(full, sizeof(full), "%s/%s", CHARS_DIR, file);
  FILE *f = fopen(full, "wb");
  if (!f) {
    heap_caps_free(buf);
    httpd_resp_set_status(req, "500 Internal Server Error");
    return httpd_resp_sendstr(req, "Failed to write /spiflash/chars");
  }
  size_t written = fwrite(buf, 1, (size_t)received, f);
  fclose(f);
  heap_caps_free(buf);
  if (written != (size_t)received) {
    unlink(full);
    httpd_resp_set_status(req, "507 Insufficient Storage");
    return httpd_resp_sendstr(req, "Storage partition full");
  }

  xSemaphoreTake(s_lock, portMAX_DELAY);
  scan_chars_locked(id);
  save_active_id_locked();
  s_switch_pending = true;
  xSemaphoreGive(s_lock);

  m5_pocket_bridge_set_text("charApMsg", "Uploaded!");
  httpd_resp_set_type(req, "application/json");
  return httpd_resp_sendstr(req, "{\"ok\":true}");
}

static esp_err_t http_select(httpd_req_t *req) {
  char query[64] = {0}, val[16] = {0};
  int idx = 0;
  if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
      httpd_query_key_value(query, "index", val, sizeof(val)) == ESP_OK) {
    idx = atoi(val);
  }
  xSemaphoreTake(s_lock, portMAX_DELAY);
  if (idx >= 0 && idx < s_char_count) {
    s_active_idx = idx;
    save_active_id_locked();
    s_switch_pending = true;
  }
  xSemaphoreGive(s_lock);
  return httpd_resp_sendstr(req, "{\"ok\":true}");
}

static esp_err_t http_delete(httpd_req_t *req) {
  char query[96] = {0}, raw_file[64] = {0}, file[48] = {0};
  if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
      httpd_query_key_value(query, "file", raw_file, sizeof(raw_file)) ==
          ESP_OK &&
      safe_filename(raw_file, file)) {
    char full[256];
    snprintf(full, sizeof(full), "%s/%s", CHARS_DIR, file);
    unlink(full);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    scan_chars_locked(NULL);
    save_active_id_locked();
    s_switch_pending = true;
    xSemaphoreGive(s_lock);
  }
  return httpd_resp_sendstr(req, "{\"ok\":true}");
}

static void stop_ap(void);

static esp_err_t http_close(httpd_req_t *req) {
  httpd_resp_sendstr(req, "{\"ok\":true}");
  m5_pocket_bridge_dispatch_request("char ap_stop", 12);
  return ESP_OK;
}

static void start_ap(void) {
  if (s_ap_active)
    return;
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
  snprintf(s_ap_ssid, sizeof(s_ap_ssid), "%s-%02X%02X", AP_SSID_PREFIX, mac[4],
           mac[5]);

  if (!s_wifi_inited) {
    esp_netif_init();
    esp_event_loop_create_default();
    s_ap_netif = esp_netif_create_default_wifi_ap();
    wifi_init_config_t wcfg = WIFI_INIT_CONFIG_DEFAULT();
    if (esp_wifi_init(&wcfg) != ESP_OK) {
      ESP_LOGE(TAG, "esp_wifi_init failed");
      return;
    }
    s_wifi_inited = true;
  }

  wifi_config_t ap_cfg = {0};
  size_t ssid_len = strlen(s_ap_ssid);
  if (ssid_len > sizeof(ap_cfg.ap.ssid))
    ssid_len = sizeof(ap_cfg.ap.ssid);
  memcpy(ap_cfg.ap.ssid, s_ap_ssid, ssid_len);
  ap_cfg.ap.ssid_len = (uint8_t)ssid_len;
  ap_cfg.ap.max_connection = 4;
  ap_cfg.ap.authmode = WIFI_AUTH_OPEN;
  ap_cfg.ap.channel = 1;

  ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_AP));
  ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap_cfg));
  ESP_ERROR_CHECK(esp_wifi_start());

  httpd_config_t hcfg = HTTPD_DEFAULT_CONFIG();
  hcfg.max_uri_handlers = 10;
  hcfg.stack_size = 6144;
  if (httpd_start(&s_httpd, &hcfg) == ESP_OK) {
    const httpd_uri_t uris[] = {
        {.uri = "/", .method = HTTP_GET, .handler = http_index},
        {.uri = "/api/chars", .method = HTTP_GET, .handler = http_list_chars},
        {.uri = "/api/upload", .method = HTTP_POST, .handler = http_upload_pak},
        {.uri = "/api/select", .method = HTTP_POST, .handler = http_select},
        {.uri = "/api/delete", .method = HTTP_POST, .handler = http_delete},
        {.uri = "/api/close", .method = HTTP_POST, .handler = http_close},
        {.uri = "/generate_204", .method = HTTP_GET, .handler = http_redirect},
        {.uri = "/hotspot-detect.html", .method = HTTP_GET, .handler = http_redirect},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) {
      httpd_register_uri_handler(s_httpd, &uris[i]);
    }
  }

  s_dns_run = true;
  s_dns_alive = true;
  xTaskCreatePinnedToCore(dns_task, "l2d_dns", 3072, NULL, 3, NULL, 0);

  s_ap_active = true;
  m5_pocket_bridge_set_text("charApSsid", s_ap_ssid);
  m5_pocket_bridge_set_text("charApUrl", AP_URL);
  m5_pocket_bridge_set_bool("charApActive", true);
  ESP_LOGI(TAG, "SoftAP started: SSID=%s URL=%s", s_ap_ssid, AP_URL);
}

static void stop_ap(void) {
  if (!s_ap_active)
    return;
  s_dns_run = false;
  for (int i = 0; i < 20 && s_dns_alive; i++)
    vTaskDelay(pdMS_TO_TICKS(25));
  if (s_httpd) {
    httpd_stop(s_httpd);
    s_httpd = NULL;
  }
  esp_wifi_stop();
  s_ap_active = false;
  m5_pocket_bridge_set_bool("charApActive", false);
  ESP_LOGI(TAG, "SoftAP stopped");
}

void live2d_chars_stop_ap(void) { stop_ap(); }

bool live2d_chars_storage_ready(void) { return s_storage_ready; }

void live2d_chars_request_reload(const char *select_char,
                                 const char *select_scene) {
  if (!s_lock)
    return;
  xSemaphoreTake(s_lock, portMAX_DELAY);
  scan_chars_locked(select_char && select_char[0] ? select_char : NULL);
  scan_scenes_and_motions_locked(select_scene);
  if (select_char && select_char[0])
    save_active_id_locked();
  s_switch_pending = true;
  s_motions_pending = true;
  if (s_scene_count > 0 || s_active_scene_idx >= 0)
    s_scene_pending = true;
  xSemaphoreGive(s_lock);
}

bool live2d_chars_handle_request(m5_pocket_app *app,
                                 const m5_pocket_request *request) {
  (void)app;
  if (!request || !request->name)
    return false;

  if (request->name_length == 5 && strncmp(request->name, "scene", 5) == 0) {
    const char *sub = request->text + 5;
    while (*sub == ' ')
      sub++;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (strncmp(sub, "next", 4) == 0) {
      if (s_scene_count > 0) {
        s_active_scene_idx++;
        if (s_active_scene_idx >= s_scene_count)
          s_active_scene_idx = -1; /* wrap back to built-in scenes */
        s_scene_pending = true;
      }
    } else if (strncmp(sub, "clear", 5) == 0) {
      s_active_scene_idx = -1;
      s_scene_pending = true;
    }
    xSemaphoreGive(s_lock);
    return true;
  }

  if (request->name_length != 4 || strncmp(request->name, "char", 4) != 0) {
    return false;
  }

  const char *sub = request->text + 4;
  while (*sub == ' ')
    sub++;

  if (strncmp(sub, "next", 4) == 0) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_char_count > 1) {
      s_active_idx = (s_active_idx + 1) % s_char_count;
      save_active_id_locked();
      auto_match_scene_for_char_locked();
      s_switch_pending = true;
    }
    int cur = s_active_idx, cnt = s_char_count;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "request 'char next' -> active=%d/%d", cur, cnt);
    return true;
  }
  if (strncmp(sub, "prev", 4) == 0) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_char_count > 1) {
      s_active_idx = (s_active_idx + s_char_count - 1) % s_char_count;
      save_active_id_locked();
      auto_match_scene_for_char_locked();
      s_switch_pending = true;
    }
    int cur = s_active_idx, cnt = s_char_count;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "request 'char prev' -> active=%d/%d", cur, cnt);
    return true;
  }
  if (strncmp(sub, "select", 6) == 0) {
    int idx = request->argc >= 1 ? (int)request->args[0] : atoi(sub + 6);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (idx >= 0 && idx < s_char_count) {
      s_active_idx = idx;
      save_active_id_locked();
      auto_match_scene_for_char_locked();
      s_switch_pending = true;
    }
    xSemaphoreGive(s_lock);
    return true;
  }
  if (strncmp(sub, "ap_start", 8) == 0) {
    start_ap();
    return true;
  }
  if (strncmp(sub, "ap_stop", 7) == 0) {
    stop_ap();
    return true;
  }
  return true;
}
