/*
 * SPDX-License-Identifier: MIT
 *
 * Dynamic `.l2d.pak` v1 (@2x) character pack loader for M5Stack Tab5 (ESP32-P4).
 * Scans `/spiflash/chars/` (wear-levelled FAT `storage` partition)
 * and optionally `/sd/chars/` when a microSD card is mounted.
 */
#include "live2d_chars_tab5.h"

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_rom_crc.h"
#include "esp_vfs_fat.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "pocket/textures.h"
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>

static const char *TAG = "live2d_chars_tab5";

#define BASE_PATH "/spiflash"
#define CHARS_DIR BASE_PATH "/chars"
#define SD_CHARS_DIR "/sd/chars"
#define ACTIVE_FILE CHARS_DIR "/active.txt"

#define L2D_PAK_MAGIC 0x5044324CU /* 'L2DP' LE */
#define L2D_PAK_VERSION 1U
#define L2D_PAK_HEADER_SIZE 64U
#define L2D_PAK_RIG_FLOATS 24U
#define L2D_PAK_RIG_BYTES (L2D_PAK_RIG_FLOATS * 4U)
#define L2D_LAYER_COUNT 12U
#define L2D_TEX_SLOT_COUNT 17U
#define MAX_CHARS 16
#define MAX_PAK_BYTES (2400 * 1024)

typedef struct {
  bool builtin;
  char id[24];
  char name[24];
  char path[128];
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
static int32_t s_ext_handles[L2D_TEX_SLOT_COUNT];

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

static bool has_pak_suffix(const char *name) {
  size_t len = strlen(name);
  return len > 8 && strcasecmp(name + len - 8, ".l2d.pak") == 0;
}

static bool validate_pak_bytes(const uint8_t *buf, size_t len, char out_id[24],
                               char out_name[24]) {
  if (!buf || len < L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4U)
    return false;
  if (rd_u32(buf) != L2D_PAK_MAGIC)
    return false;
  if (rd_u16(buf + 4) != L2D_PAK_VERSION)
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

static int cmp_char_entry(const void *a, const void *b) {
  const char_entry_t *ca = (const char_entry_t *)a;
  const char_entry_t *cb = (const char_entry_t *)b;
  return strcasecmp(ca->id, cb->id);
}

static void scan_dir_locked(const char *dir_path) {
  DIR *dir = opendir(dir_path);
  if (!dir)
    return;
  struct dirent *ent;
  while ((ent = readdir(dir)) != NULL && s_char_count < MAX_CHARS) {
    if (!has_pak_suffix(ent->d_name))
      continue;
    char full[256];
    snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
    struct stat st;
    if (stat(full, &st) != 0 ||
        st.st_size < (off_t)(L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4) ||
        (size_t)st.st_size > MAX_PAK_BYTES)
      continue;
    FILE *f = fopen(full, "rb");
    if (!f)
      continue;
    uint8_t hdr[L2D_PAK_HEADER_SIZE];
    size_t got = fread(hdr, 1, sizeof(hdr), f);
    fclose(f);
    if (got != sizeof(hdr) || rd_u32(hdr) != L2D_PAK_MAGIC ||
        rd_u16(hdr + 4) != L2D_PAK_VERSION)
      continue;

    char_entry_t *ce = &s_chars[s_char_count++];
    ce->builtin = false;
    memcpy(ce->id, hdr + 16, 23);
    ce->id[23] = '\0';
    memcpy(ce->name, hdr + 40, 23);
    ce->name[23] = '\0';
    if (!ce->name[0])
      memcpy(ce->name, ce->id, sizeof(ce->name));
    snprintf(ce->path, sizeof(ce->path), "%.*s", (int)(sizeof(ce->path) - 1),
             full);
    ce->bytes = (uint32_t)st.st_size;
  }
  closedir(dir);
}

static void scan_chars_locked(const char *prefer_id) {
  memset(s_chars, 0, sizeof(s_chars));
  s_chars[0].builtin = true;
  strncpy(s_chars[0].id, "mika", sizeof(s_chars[0].id) - 1);
  strncpy(s_chars[0].name, "Mika", sizeof(s_chars[0].name) - 1);
  s_char_count = 1;

  if (s_storage_ready)
    scan_dir_locked(CHARS_DIR);
  scan_dir_locked(SD_CHARS_DIR);

  if (s_char_count > 2) {
    qsort(&s_chars[1], (size_t)(s_char_count - 1), sizeof(char_entry_t),
          cmp_char_entry);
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

static void save_active_id_on_internal_stack(void *arg) {
  const char *id = (const char *)arg;
  if (!s_storage_ready || !id)
    return;
  FILE *f = fopen(ACTIVE_FILE, "w");
  if (!f)
    return;
  fprintf(f, "%s\n", id);
  fclose(f);
}

esp_err_t live2d_chars_tab5_init(void) {
  if (!s_lock)
    s_lock = xSemaphoreCreateMutex();
  for (unsigned i = 0; i < L2D_TEX_SLOT_COUNT; i++)
    s_ext_handles[i] = -1;

  const esp_vfs_fat_mount_config_t cfg = {
      .format_if_mount_failed = true,
      .max_files = 4,
      .allocation_unit_size = CONFIG_WL_SECTOR_SIZE,
  };
  esp_err_t err =
      esp_vfs_fat_spiflash_mount_rw_wl(BASE_PATH, "storage", &cfg, &s_wl);
  if (err == ESP_OK) {
    s_storage_ready = true;
  } else {
    ESP_LOGW(TAG, "storage FAT mount failed (%s); using built-in Mika only",
             esp_err_to_name(err));
    s_storage_ready = false;
  }

  char saved_id[24] = {0};
  if (s_storage_ready) {
    mkdir(CHARS_DIR, 0775);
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
  s_switch_pending = true;
  xSemaphoreGive(s_lock);

  ESP_LOGI(TAG, "discovered %d character(s), active=%d (%s)", s_char_count,
           s_active_idx, s_chars[s_active_idx].name);
  return ESP_OK;
}

typedef struct {
  char path[128];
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

  read_pak_ctx_t rctx = {0};
  snprintf(rctx.path, sizeof(rctx.path), "%.*s", (int)(sizeof(rctx.path) - 1),
           ce->path);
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
  const size_t total = rd_u32(p + 8);
  float rig_floats[L2D_PAK_RIG_FLOATS];
  for (unsigned i = 0; i < L2D_PAK_RIG_FLOATS; i++) {
    rig_floats[i] = rd_f32(p + L2D_PAK_HEADER_SIZE + i * 4U);
  }

  size_t off = L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES;
  uint16_t mesh_count = rd_u16(p + off);
  uint16_t tex_count = rd_u16(p + off + 2);
  off += 4;

  float mesh_buf[256];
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

  free_external_textures(rt);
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
  m5_pocket_bridge_set_text("charId", id[0] ? id : ce->id);
  m5_pocket_bridge_set_text("charName", name[0] ? name : ce->name);
  m5_pocket_bridge_set_number("charCount", (double)count);
  m5_pocket_bridge_set_number("charIndex", (double)idx);
  m5_pocket_bridge_set_array("charRig", rig_floats, L2D_PAK_RIG_FLOATS);
  m5_pocket_bridge_set_array("charTexHandles", handle_arr, L2D_TEX_SLOT_COUNT);
  m5_pocket_bridge_set_number("charGen", (double)s_char_gen);
  ESP_LOGI(TAG, "loaded external character '%s' (%s, gen=%u)", name, ce->path,
           (unsigned)s_char_gen);
  return true;
}

void live2d_chars_tab5_before_frame(m5_pocket_app *app) {
  if (!s_switch_pending || !app)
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

bool live2d_chars_tab5_handle_request(m5_pocket_app *app,
                                      const m5_pocket_request *request) {
  (void)app;
  if (!request || !request->name || request->name_length != 4 ||
      strncmp(request->name, "char", 4) != 0)
    return false;
  const char *arg = request->text + 4;
  while (*arg == ' ')
    arg++;
  if (strncmp(arg, "next", 4) == 0 || strncmp(arg, "prev", 4) == 0) {
    char chosen_id[24] = {0};
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_char_count > 1) {
      int dir = (strncmp(arg, "next", 4) == 0) ? 1 : -1;
      s_active_idx = (s_active_idx + dir + s_char_count) % s_char_count;
      strncpy(chosen_id, s_chars[s_active_idx].id, sizeof(chosen_id) - 1);
      s_switch_pending = true;
    }
    int cur = s_active_idx, cnt = s_char_count;
    xSemaphoreGive(s_lock);
    if (chosen_id[0]) {
      m5_pocket_app_run_internal(save_active_id_on_internal_stack, chosen_id);
    }
    ESP_LOGI(TAG, "request 'char %s' -> active=%d/%d (%s)",
             strncmp(arg, "next", 4) == 0 ? "next" : "prev", cur, cnt,
             chosen_id);
    return true;
  }
  if (strncmp(arg, "select ", 7) == 0) {
    const char *target = arg + 7;
    char chosen_id[24] = {0};
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < s_char_count; i++) {
      if (strcmp(s_chars[i].id, target) == 0) {
        s_active_idx = i;
        strncpy(chosen_id, s_chars[i].id, sizeof(chosen_id) - 1);
        s_switch_pending = true;
        break;
      }
    }
    xSemaphoreGive(s_lock);
    if (chosen_id[0]) {
      m5_pocket_app_run_internal(save_active_id_on_internal_stack, chosen_id);
    }
    return true;
  }
  if (strncmp(arg, "ap_start", 8) == 0 || strncmp(arg, "ap_stop", 7) == 0) {
    m5_pocket_bridge_set_bool("charApActive", false);
    m5_pocket_bridge_set_text("charApSsid", "Tab5 USB/SD");
    m5_pocket_bridge_set_text("charApUrl", "/sd/chars/.l2d.pak");
    return true;
  }
  return true;
}
