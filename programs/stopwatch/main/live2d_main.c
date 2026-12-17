/*
 * SPDX-License-Identifier: MIT
 *
 * M5Stack StopWatch Live2D Player entry point.
 * Wraps the upstream StopWatch BSP + services with dynamic `.l2d.pak`
 * character switching & on-demand SoftAP upload (`live2d_chars.c`).
 */
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "live2d_chars.h"
#include "live2d_sync.h"
#include "m5_pocket/app.h"
#include "m5_stopwatch/bsp.h"
#include "nvs_flash.h"
#include "services.h"
#include <time.h>

static const char *TAG = "stopwatch_live2d";

#define TRANSFER_ROWS 32

static m5_stopwatch_handles_t board;
static m5_pocket_app *s_app;

static bool wait_refresh(void *context, uint32_t timeout_ms,
                         pocket_display_esp_lcd_refresh *out) {
  (void)context;
  return m5_stopwatch_display_wait_refresh(timeout_ms, &out->start_us,
                                           &out->period_us);
}

#define SW_BTN_A 0x0100u     /* BTN.LTRIGGER: Left button -> cycle expression */
#define SW_BTN_B 0x0200u     /* BTN.RTRIGGER: Right button -> cycle background */
#define SW_BTN_CHORD 0x0001u /* BTN.SELECT: Left+Right chord -> switch character */

/* Hardware A+B chord arbiter:
 *   - Pressing A + B together immediately emits SW_BTN_CHORD (once per press)
 *     and suppresses single-button triggers until both keys are released.
 *   - Releasing a single A or B tap (without chord) emits SW_BTN_A or SW_BTN_B. */
static uint32_t buttons(void *context) {
  (void)context;
  static uint32_t s_prev_raw = 0;
  static bool s_chord_latched = false;
  const uint32_t raw = stopwatch_services_buttons() & (SW_BTN_A | SW_BTN_B);
  uint32_t out = 0;
  if (raw == (SW_BTN_A | SW_BTN_B)) {
    if (!s_chord_latched) {
      s_chord_latched = true;
      out = SW_BTN_CHORD;
    }
  } else if (raw == 0) {
    if (!s_chord_latched && s_prev_raw != 0) {
      out = s_prev_raw;
    }
    s_chord_latched = false;
  }
  s_prev_raw = raw;
  return out;
}

static bool touch_read(float *x, float *y) {
  if (!board.touch || esp_lcd_touch_read_data(board.touch) != ESP_OK)
    return false;
  esp_lcd_touch_point_data_t point;
  uint8_t count = 0;
  if (esp_lcd_touch_get_data(board.touch, &point, &count, 1) != ESP_OK ||
      count == 0)
    return false;
  *x = point.x;
  *y = point.y;
  return true;
}

#define TOUCH_PERIOD_MS 16
static portMUX_TYPE touch_lock = portMUX_INITIALIZER_UNLOCKED;
static struct {
  bool down;
  float x, y;
} touch_latest;

static void touch_task(void *arg) {
  (void)arg;
  TickType_t wake = xTaskGetTickCount();
  for (;;) {
    float x = 0, y = 0;
    const bool down = touch_read(&x, &y);
    portENTER_CRITICAL(&touch_lock);
    touch_latest.down = down;
    touch_latest.x = x;
    touch_latest.y = y;
    portEXIT_CRITICAL(&touch_lock);
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(TOUCH_PERIOD_MS));
  }
}

static bool touch(void *context, float *x, float *y) {
  (void)context;
  portENTER_CRITICAL(&touch_lock);
  const bool down = touch_latest.down;
  *x = touch_latest.x;
  *y = touch_latest.y;
  portEXIT_CRITICAL(&touch_lock);
  return down;
}

static int64_t s_next_clock_us = 0;

/* Lean per-frame hook: IMU + battery are published by services.c sensors_task;
 * refresh wall-clock hour/minute/second at 1 Hz for motion time triggers. */
static void before_frame(void *context) {
  (void)context;
  const int64_t now_us = esp_timer_get_time();
  if (now_us >= s_next_clock_us) {
    s_next_clock_us = now_us + 1000000LL;
    const time_t now = time(NULL);
    struct tm local;
    localtime_r(&now, &local);
    m5_pocket_bridge_set_number("hour", local.tm_hour);
    m5_pocket_bridge_set_number("minute", local.tm_min);
    m5_pocket_bridge_set_number("second", local.tm_sec);
  }
  live2d_sync_before_frame();
  if (s_app)
    live2d_chars_before_frame(s_app);
}

static void on_request(void *context, const m5_pocket_request *request) {
  (void)context;
  if (live2d_sync_handle_request(s_app, request))
    return;
  if (live2d_chars_handle_request(s_app, request))
    return;
  stopwatch_services_request(request);
}

static void init_nvs(void) {
  esp_err_t err = nvs_flash_init();
  if (err == ESP_ERR_NVS_NO_FREE_PAGES ||
      err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    ESP_ERROR_CHECK(nvs_flash_erase());
    err = nvs_flash_init();
  }
  ESP_ERROR_CHECK(err);
}

void app_main(void) {
  init_nvs();
  const m5_stopwatch_config_t board_config = M5_STOPWATCH_CONFIG_DEFAULT();
  ESP_ERROR_CHECK(m5_stopwatch_init(&board_config, &board));
  ESP_ERROR_CHECK(stopwatch_services_start());
  ESP_ERROR_CHECK(live2d_chars_init());
  ESP_ERROR_CHECK(live2d_sync_init());

  m5_pocket_app_config config;
  m5_pocket_app_config_defaults(&config);
  config.display.kind = M5_POCKET_DISPLAY_ESP_LCD;
  config.display.render_lanes = true;
  config.display.render_lanes_helper_core = 0;
  config.display.render_lanes_band_rows = 32;
  config.display.lcd = (pocket_display_esp_lcd_config){
      .panel = board.lcd,
      .io = board.lcd_io,
      .width = M5_STOPWATCH_LCD_H_RES,
      .height = M5_STOPWATCH_LCD_V_RES,
      .strip_rows = M5_STOPWATCH_LCD_V_RES,
      .buffer_count = 2,
      .frame_buffer_budget =
          2 * M5_STOPWATCH_LCD_H_RES * M5_STOPWATCH_LCD_V_RES * 2,
      .byte_swap = true,
      .transfer_rows = TRANSFER_ROWS,
      .buffer_caps = MALLOC_CAP_SPIRAM,
      .wait_refresh = wait_refresh,
      .presenter_core = 0,
      .column_alignment = 2,
  };
  config.input.buttons = buttons;
  config.input.touch = touch;
  config.before_frame = before_frame;
  config.on_request = on_request;
  config.heap_limit = 12 * 1024 * 1024;
  /* Cap Oxide heap at 752 KiB so ValueHeap growth (+87 KiB, 725 -> 812 KiB)
   * hits safepoint over_cap and triggers collect()+compact_values() proactively
   * between character swaps, keeping heap_res ~725 KiB with O(1) memory forever. */
  config.js_heap_limit = 752 * 1024;
  config.js_prefer_psram = true;
  config.js_texture_budget = 3 * 1024 * 1024;
  config.js_gc_growth = 128 * 1024;
  config.js_stack_limit = 96 * 1024;
  config.task_stack_bytes = 128 * 1024;
  config.task_stack_caps = MALLOC_CAP_SPIRAM;
  config.task_core = 1;

  ESP_ERROR_CHECK(xTaskCreatePinnedToCore(touch_task, "touch", 4096, NULL, 4,
                                          NULL, 0) == pdPASS
                      ? ESP_OK
                      : ESP_ERR_NO_MEM);
  ESP_ERROR_CHECK(m5_pocket_app_start(&config, &s_app));
  stopwatch_services_set_app(s_app);
  ESP_LOGI(TAG, "running, free internal=%u psram=%u",
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
}
