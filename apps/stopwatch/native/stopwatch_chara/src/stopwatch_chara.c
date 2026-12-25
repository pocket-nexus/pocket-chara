/* SPDX-License-Identifier: Apache-2.0 */
/* Lightweight StopWatch peripheral bridge for Pocket Chara on upstream
 * PocketJS + @pocketjs/targets (`m5_bsp_stopwatch`).
 *
 * Runs I2C sensor polling (BMI270 IMU @ 50 Hz, PM1 battery @ 1 Hz) on Core 0
 * so Core 1 (QuickJS-ng + rasterizer) never blocks on I2C transactions.
 */
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "m5_stopwatch/bsp.h"
#include "pocket_app/app.h"
#include "stopwatch_chara_plugin.h"
#include <stdbool.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>

static const char *TAG = "sw_chara";

#define BUTTON_A_BIT 0x0100u     /* BTN.LTRIGGER: Left tap -> cycle mood */
#define BUTTON_B_BIT 0x0200u     /* BTN.RTRIGGER: Right tap -> cycle scene */
#define BUTTON_CHORD_BIT 0x0001u /* BTN.SELECT: A+B chord -> switch character */
#define SENSOR_PERIOD_MS 20      /* 50 Hz IMU */
#define BATTERY_DIVIDER 50       /* 1 Hz battery */
#define CHORD_RELEASE_DEBOUNCE_US 80000 /* 80 ms post-chord release guard */

static bool s_imu_ready = false;

static void sync_clock_from_rtc(void) {
  struct tm rtc_tm;
  if (m5_stopwatch_rtc_get(&rtc_tm) == ESP_OK) {
    time_t secs = mktime(&rtc_tm);
    if (secs > 0) {
      struct timeval tv = {.tv_sec = secs, .tv_usec = 0};
      settimeofday(&tv, NULL);
    }
  }
}

static void publish_sensors_once(bool read_battery) {
  if (read_battery) {
    m5_stopwatch_battery_t bat;
    if (m5_stopwatch_battery_read(&bat) == ESP_OK) {
      pocket_bridge_set_number("batteryLevel", (double)bat.level);
      pocket_bridge_set_bool("charging", bat.charging);
    }
  }
  if (s_imu_ready) {
    m5_stopwatch_imu_sample_t imu;
    if (m5_stopwatch_imu_read(&imu) == ESP_OK) {
      pocket_bridge_set_number("accelX", (double)imu.accel_x);
      pocket_bridge_set_number("accelY", (double)imu.accel_y);
      pocket_bridge_set_number("accelZ", (double)imu.accel_z);
      pocket_bridge_set_number("gyroX", (double)imu.gyro_x);
      pocket_bridge_set_number("gyroY", (double)imu.gyro_y);
      pocket_bridge_set_number("gyroZ", (double)imu.gyro_z);
    }
  }
}

static void sensors_task(void *arg) {
  (void)arg;
  TickType_t wake = xTaskGetTickCount();
  unsigned tick = 0;
  for (;;) {
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(SENSOR_PERIOD_MS));
    publish_sensors_once((tick++ % BATTERY_DIVIDER) == 0);
  }
}

void stopwatch_chara_plugin_init(void) {
  sync_clock_from_rtc();
  if (m5_stopwatch_imu_init() == ESP_OK) {
    s_imu_ready = true;
    ESP_LOGI(TAG, "BMI270 IMU ready");
  } else {
    ESP_LOGW(TAG, "BMI270 IMU init failed");
  }
  m5_stopwatch_display_set_brightness(70);
  publish_sensors_once(true);
  if (xTaskCreatePinnedToCore(sensors_task, "sw_sensors", 4096, NULL, 4, NULL,
                              0) != pdPASS) {
    ESP_LOGW(TAG, "failed to start sensor task");
  }
}

static uint32_t read_raw_buttons(void) {
  uint32_t bits = 0;
  if (!gpio_get_level(M5_STOPWATCH_PIN_BUTTON_A)) {
    bits |= BUTTON_A_BIT;
  }
  if (!gpio_get_level(M5_STOPWATCH_PIN_BUTTON_B)) {
    bits |= BUTTON_B_BIT;
  }
  return bits;
}

/* Hardware A+B chord arbiter (called once per frame by pocket_app/src/input.c):
 *   - Pressing A + B together immediately emits BUTTON_CHORD_BIT (once per
 *     press) and suppresses single-button triggers until both keys are released
 *     and stay quiet past CHORD_RELEASE_DEBOUNCE_US (preventing staggered
 *     release bounce from firing a spurious single A or B tap).
 *   - Releasing a single A or B tap (without chord) emits BUTTON_A_BIT or
 *     BUTTON_B_BIT. */
uint32_t stopwatch_chara_plugin_buttons(void *context) {
  (void)context;
  static uint32_t s_prev_raw = 0;
  static bool s_chord_latched = false;
  static int64_t s_chord_quiet_until_us = 0;
  const int64_t now_us = esp_timer_get_time();
  const uint32_t raw = read_raw_buttons() & (BUTTON_A_BIT | BUTTON_B_BIT);
  uint32_t out = 0;
  if (raw == (BUTTON_A_BIT | BUTTON_B_BIT)) {
    if (!s_chord_latched) {
      s_chord_latched = true;
      out = BUTTON_CHORD_BIT;
    }
    s_chord_quiet_until_us = now_us + CHORD_RELEASE_DEBOUNCE_US;
  } else if (raw == 0) {
    if (s_chord_latched) {
      s_chord_latched = false;
      s_chord_quiet_until_us = now_us + CHORD_RELEASE_DEBOUNCE_US;
    } else if (s_prev_raw != 0 && now_us >= s_chord_quiet_until_us) {
      out = s_prev_raw;
    }
  } else if (now_us < s_chord_quiet_until_us) {
    /* Staggered contact bounce right after releasing a chord: stay latched. */
    s_chord_latched = true;
  }
  s_prev_raw = raw;
  return out;
}

void stopwatch_chara_plugin_before_frame(void *context) {
  (void)context;
  time_t now = time(NULL);
  struct tm local;
  localtime_r(&now, &local);
  pocket_bridge_set_number("hour", (double)local.tm_hour);
  pocket_bridge_set_number("minute", (double)local.tm_min);
  pocket_bridge_set_number("second", (double)local.tm_sec);

  const uint32_t keys = read_raw_buttons();
  pocket_bridge_set_bool("keyA", (keys & BUTTON_A_BIT) != 0);
  pocket_bridge_set_bool("keyB", (keys & BUTTON_B_BIT) != 0);
}

static bool req_is(const pocket_app_request *req, const char *name) {
  return req->name_length == strlen(name) &&
         memcmp(req->name, name, req->name_length) == 0;
}

static double req_arg(const pocket_app_request *req, size_t idx, double def) {
  return idx < req->argc ? req->args[idx] : def;
}

void stopwatch_chara_plugin_on_request(void *context,
                                       const pocket_app_request *request) {
  (void)context;
  if (!request) {
    return;
  }
  if (req_is(request, "vibrate")) {
    const double ms = req_arg(request, 0, 18.0);
    const double strength = req_arg(request, 1, 60.0);
    const uint16_t dur = ms < 1.0 ? 1 : (ms > 1000.0 ? 1000 : (uint16_t)ms);
    const uint8_t str =
        strength < 1.0 ? 1 : (strength > 100.0 ? 100 : (uint8_t)strength);
    m5_stopwatch_vibrate(dur, str);
  } else if (req_is(request, "brightness")) {
    const double pct = req_arg(request, 0, 70.0);
    const uint8_t val =
        pct < 5.0 ? 5 : (pct > 100.0 ? 100 : (uint8_t)pct);
    m5_stopwatch_display_set_brightness(val);
  }
}
