/* M5Stack Tab5 (ESP32-P4, 640x360 @2x = 1280x720 MIPI-DSI) Live2D Oxide Firmware
 * with dual-lane PPA rendering, zero-slop raw touch pointer bridge, BMI270 IMU,
 * and dynamic `.l2d.pak` (@2x) character pack loader. */
#include "esp_async_memcpy.h"
#include "esp_cache.h"
#include "esp_heap_caps.h"
#include "esp_lcd_mipi_dsi.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "live2d_chars_tab5.h"
#include "live2d_face_tab5.h"
#include "m5/tab5.h"
#include "m5_pocket/app.h"
#include "services.h"
#include <assert.h>
#include <inttypes.h>
#include <string.h>
#include <time.h>

static const char *TAG = "tab5_live2d";

/* 64 KiB strip -> 48 rows at 640px wide -> exact 24+24 50/50 split across dual
 * PPA lanes; ESP32-P4 PPA SRM performs hardware 2x bilinear upscale + 90° turn
 * into the 1280x720 MIPI-DSI framebuffer in one DMA pass! */
#define TAB5_STRIP_BYTES (64U * 1024U)
#define TAB5_PPA_MASK_BYTES (32U * 1024U)
#define TAB5_COPY_BACKLOG 12U
#define TAB5_GUEST_HEAP (24U * 1024U * 1024U)
#define TAB5_TASK_STACK (192U * 1024U)
#define TAB5_GUEST_STACK_LIMIT (144U * 1024U)
#define TAB5_STATS_PERIOD_MS 5000

typedef struct {
  m5_tab5_display_t lcd;
  uint16_t *framebuffer;
  esp_lcd_touch_handle_t touch;
  float unit;
} tab5_board_t;

static tab5_board_t board;
static m5_pocket_app *s_app;

static void start_board(void) {
  ESP_ERROR_CHECK(m5_tab5_init());
  ESP_ERROR_CHECK(m5_tab5_set_switch(M5_TAB5_SWITCH_QUICK_CHARGE, true));
  vTaskDelay(pdMS_TO_TICKS(50));
  ESP_ERROR_CHECK(m5_tab5_set_switch(M5_TAB5_SWITCH_CHARGE, true));
  ESP_ERROR_CHECK(m5_tab5_touch_reset());
  ESP_ERROR_CHECK(m5_tab5_display_new(1, &board.lcd));
  void *framebuffer = NULL;
  ESP_ERROR_CHECK(
      esp_lcd_dpi_panel_get_frame_buffer(board.lcd.panel, 1, &framebuffer));
  board.framebuffer = framebuffer;
  const size_t frame_bytes =
      (size_t)M5_TAB5_LCD_WIDTH * M5_TAB5_LCD_HEIGHT * sizeof(uint16_t);
  memset(framebuffer, 0xff, frame_bytes);
  esp_cache_msync(framebuffer, frame_bytes, ESP_CACHE_MSYNC_FLAG_DIR_C2M);
  ESP_ERROR_CHECK(m5_tab5_backlight_set(100));
  ESP_ERROR_CHECK(m5_tab5_touch_new(&board.touch));
  ESP_ERROR_CHECK(esp_lcd_touch_set_mirror_y(board.touch, true));
  ESP_ERROR_CHECK(esp_lcd_touch_set_swap_xy(board.touch, true));
}

/* One contact in logical pixels + raw zero-slop pointer bridge for Live2D gaze. */
static bool read_touch(void *context, float *x, float *y) {
  tab5_board_t *b = context;
  esp_lcd_touch_point_data_t point;
  uint8_t count = 0;
  if (esp_lcd_touch_read_data(b->touch) != ESP_OK ||
      esp_lcd_touch_get_data(b->touch, &point, &count, 1) != ESP_OK ||
      count == 0) {
    m5_pocket_bridge_set_number("pointerDown", 0.0);
    return false;
  }
  const float lx = point.x * b->unit;
  const float ly = point.y * b->unit;
  m5_pocket_bridge_set_number("pointerX", (double)lx);
  m5_pocket_bridge_set_number("pointerY", (double)ly);
  m5_pocket_bridge_set_number("pointerDown", 1.0);
  *x = lx;
  *y = ly;
  return true;
}

static void publish_face_bridge(void) {
  live2d_face_snapshot_t face;
  live2d_face_tab5_get_snapshot(&face);
  m5_pocket_bridge_set_number("faceReady", face.ready ? 1.0 : 0.0);
  m5_pocket_bridge_set_number("faceDetected", face.detected ? 1.0 : 0.0);
  if (face.detected) {
    m5_pocket_bridge_set_number("faceX", (double)face.x);
    m5_pocket_bridge_set_number("faceY", (double)face.y);
    m5_pocket_bridge_set_number("faceRoll", (double)face.roll);
    m5_pocket_bridge_set_number("faceSize", (double)face.size);
  }
}

static bool handle_face_request(const m5_pocket_request *request) {
  if (!request || !request->name || request->name_length != 4 ||
      strncmp(request->name, "face", 4) != 0)
    return false;
  const char *arg = request->text ? request->text : "";
  const bool enable = !(strcmp(arg, "off") == 0 || strcmp(arg, "0") == 0);
  live2d_face_tab5_set_enabled(enable);
  return true;
}

static int64_t s_next_imu_us = 0;
static int64_t s_next_slow_us = 0;

/* Lean per-frame sensor publisher: only IMU (30 Hz) + clock/battery (0.5 Hz),
 * avoiding factory services.c per-frame localtime_r & expander/I2C churn. */
static void publish_live2d_sensors(void) {
  const int64_t now = esp_timer_get_time();
  if (now >= s_next_imu_us) {
    s_next_imu_us = now + 33000;
    m5_tab5_imu_reading_t imu;
    if (m5_tab5_imu_read(&imu) == ESP_OK) {
      m5_pocket_bridge_set_number("accelX", imu.accel_x);
      m5_pocket_bridge_set_number("accelY", imu.accel_y);
      m5_pocket_bridge_set_number("accelZ", imu.accel_z);
      m5_pocket_bridge_set_number("gyroX", imu.gyro_x);
      m5_pocket_bridge_set_number("gyroY", imu.gyro_y);
      m5_pocket_bridge_set_number("gyroZ", imu.gyro_z);
    }
  }
  if (now >= s_next_slow_us) {
    s_next_slow_us = now + 2000000;
    const time_t t = time(NULL);
    struct tm local;
    localtime_r(&t, &local);
    m5_pocket_bridge_set_number("hour", local.tm_hour);
    m5_pocket_bridge_set_number("minute", local.tm_min);
    m5_tab5_power_reading_t power;
    if (m5_tab5_power_monitor_read(&power) == ESP_OK) {
      float pct = (power.bus_voltage - 3.3f) / (4.15f - 3.3f) * 100.0f;
      if (pct < 0.0f) pct = 0.0f;
      if (pct > 100.0f) pct = 100.0f;
      m5_pocket_bridge_set_number("batteryLevel", (int)(pct + 0.5f));
      m5_pocket_bridge_set_number("charging", power.current > 0.05f ? 1.0 : 0.0);
    }
  }
}

static void before_frame(void *context) {
  (void)context;
  publish_live2d_sensors();
  publish_face_bridge();
  if (s_app)
    live2d_chars_tab5_before_frame(s_app);
}

static void on_request(void *context, const m5_pocket_request *request) {
  if (live2d_chars_tab5_handle_request(s_app, request))
    return;
  if (handle_face_request(request))
    return;
  tab5_services_request(context, request);
}

static void display_config(m5_pocket_display_config *display, uint32_t width,
                           uint32_t height, uint32_t scale) {
  async_memcpy_handle_t copy = NULL;
  async_memcpy_config_t copy_config = ASYNC_MEMCPY_DEFAULT_CONFIG();
  copy_config.backlog = TAB5_COPY_BACKLOG;
  copy_config.dma_burst_size = 64;
  ESP_ERROR_CHECK(esp_async_memcpy_install_gdma_axi(&copy_config, &copy));
  uint32_t line_rows = 1U;
  while ((line_rows * width * 2U) % 128U != 0U)
    ++line_rows;
  uint32_t quantum = line_rows;
  while (quantum % 8U != 0U || quantum % line_rows != 0U)
    ++quantum;
  assert(height % quantum == 0U);
  const uint32_t strip_rows =
      TAB5_STRIP_BYTES / (width * 2U) / quantum * quantum;
  assert(strip_rows >= quantum);
  display->kind = M5_POCKET_DISPLAY_ESP_DPI;
  display->dpi = (pocket_display_esp_dpi_config){
      .framebuffer = board.framebuffer,
      .panel_width = M5_TAB5_LCD_WIDTH,
      .panel_height = M5_TAB5_LCD_HEIGHT,
      .role = POCKET_DISPLAY_ROLE_PRIMARY,
      .width = width,
      .height = height,
      .turned = true,
      .scale = scale,
      .strip_rows = strip_rows,
      .row_alignment = quantum,
      .frame_buffer_budget = (size_t)width * 2U * strip_rows * 2U,
      .copy = copy,
      .move_copy = copy,
  };
  display->ppa = true;
  display->ppa_lanes = 2;
  display->ppa_helper_core = 1;
  display->ppa_row_alignment = quantum;
  display->ppa_mask_budget = TAB5_PPA_MASK_BYTES;
  ESP_LOGI(TAG,
           "picture %" PRIu32 "x%" PRIu32 " turned scale=%" PRIu32
           "x, strips of %" PRIu32 " rows",
           width, height, scale, strip_rows);
}

void app_main(void) {
  start_board();
  const tab5_services_config_t services = {
      .touch = board.touch,
      .panel_name = m5_tab5_panel_name(board.lcd.kind),
  };
  tab5_services_start(&services);
  ESP_ERROR_CHECK(live2d_chars_tab5_init());

  m5_pocket_app_config config;
  m5_pocket_app_config_defaults(&config);
  assert(config.image->facts && config.image->facts->display);
  const uint32_t density = config.image->facts->display->raster_density;
  assert(density >= 1U);
  const uint32_t rw = config.image->logical_width * density;
  const uint32_t rh = config.image->logical_height * density;
  const uint32_t display_scale =
      (rw > 0U && M5_TAB5_LCD_HEIGHT >= rw) ? (M5_TAB5_LCD_HEIGHT / rw) : 1U;
  assert(rw * display_scale <= M5_TAB5_LCD_HEIGHT);
  assert(rh * display_scale <= M5_TAB5_LCD_WIDTH);
  board.unit = 1.0f / (float)(density * display_scale);
  display_config(&config.display, rw, rh, display_scale);
  config.input.context = &board;
  config.input.touch = read_touch;
  config.heap_limit = TAB5_GUEST_HEAP;
  config.js_heap_limit = TAB5_GUEST_HEAP;
  config.js_texture_budget = 6U * 1024U * 1024U;
  config.js_stack_limit = TAB5_GUEST_STACK_LIMIT;
  config.js_prefer_psram = true;
  config.task_stack_bytes = TAB5_TASK_STACK;
  config.task_stack_caps = MALLOC_CAP_SPIRAM;
  config.task_core = 0;
  config.before_frame = before_frame;
  config.on_request = on_request;
  ESP_ERROR_CHECK(m5_pocket_app_start(&config, &s_app));
  live2d_face_tab5_start();

  m5_pocket_app_stats last = {0};
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(TAB5_STATS_PERIOD_MS));
    m5_pocket_app_stats stats;
    if (m5_pocket_app_get_stats(s_app, &stats) != ESP_OK)
      continue;
    ESP_LOGI(TAG,
             "fps=%.1f skipped=%" PRIu32 " errors=%" PRIu32
             " frame_max_ms=%.2f stack_free=%" PRIu32
             " psram_free=%u internal_free=%u",
             (stats.frames - last.frames) * 1000.0 / TAB5_STATS_PERIOD_MS,
             stats.frames_skipped - last.frames_skipped,
             stats.frame_errors - last.frame_errors,
             stats.max_frame_us / 1000.0, stats.stack_free_min,
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    last = stats;
  }
}
