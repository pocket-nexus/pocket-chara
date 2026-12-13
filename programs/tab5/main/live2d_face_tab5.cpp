/* M5Stack Tab5 front-camera (SC202CS / SC2336 MIPI-CSI) + ESP-DL human_face_detect
 * asynchronous face-tracking pipeline for Live2D eye-contact & head-follow.
 *
 * Hardware details verified against M5Tab5-UserDemo & m5_bsp_tab5:
 *   - Front camera power: expander 0x43 P6 (M5_TAB5_SWITCH_CAMERA)
 *   - Shared I2C bus: m5_tab5_i2c() (GPIO31 SDA, GPIO32 SCL)
 *   - Camera XCLK: GPIO36 @ 24 MHz via LEDC_TIMER_1 / LEDC_CHANNEL_2
 *     (LEDC_TIMER_0 / LEDC_CHANNEL_1 are owned by m5_bsp_tab5 LCD backlight!)
 *   - MIPI-DPHY LDO_VO3 (2.5 V) is already acquired by m5_tab5_display_new(),
 *     so esp_video_init_csi_config_t::dont_init_ldo MUST be true.
 */
#include "live2d_face_tab5.h"

#include "esp_cam_sensor_xclk.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_video_device.h"
#include "esp_video_init.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "human_face_detect.hpp"
#include "linux/videodev2.h"
#include "m5/tab5.h"

#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <fcntl.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

static const char *TAG = "tab5_face";

#define TAB5_CAM_XCLK_GPIO GPIO_NUM_36
#define TAB5_CAM_XCLK_FREQ_HZ 24000000

#define TAB5_CAM_BUF_COUNT 2
#define TAB5_FACE_TARGET_W 320
#define TAB5_FACE_STALE_US (1200 * 1000LL)
#define TAB5_FACE_TASK_STACK (24 * 1024)
#define TAB5_FACE_MIN_SCORE 0.52f

/* Front camera faces the user: mirror X so user moving right yields +faceX */
#define TAB5_FACE_MIRROR_X 1

typedef struct {
  bool ready;
  bool detected;
  float x;
  float y;
  float roll;
  float size;
  int64_t last_seen_us;
} face_shared_t;

static portMUX_TYPE s_face_mux = portMUX_INITIALIZER_UNLOCKED;
static face_shared_t s_face = {};
static std::atomic<bool> s_face_enabled{true};
static std::atomic<bool> s_task_started{false};

static inline float clampf_val(float v, float lo, float hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

static esp_cam_sensor_xclk_handle_t s_xclk_handle = nullptr;

static esp_err_t init_camera_xclk(void) {
  esp_err_t err = esp_cam_sensor_xclk_allocate(
      ESP_CAM_SENSOR_XCLK_ESP_CLOCK_ROUTER, &s_xclk_handle);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "xclk allocate failed: %s", esp_err_to_name(err));
    return err;
  }
  esp_cam_sensor_xclk_config_t xclk_cfg = {};
  xclk_cfg.esp_clock_router_cfg.xclk_pin = TAB5_CAM_XCLK_GPIO;
  xclk_cfg.esp_clock_router_cfg.xclk_freq_hz = TAB5_CAM_XCLK_FREQ_HZ;
  err = esp_cam_sensor_xclk_start(s_xclk_handle, &xclk_cfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "xclk start (GPIO36 @ 24MHz) failed: %s", esp_err_to_name(err));
    return err;
  }
  ESP_LOGI(TAG, "XCLK started on GPIO%d @ %d Hz via clock router",
           (int)TAB5_CAM_XCLK_GPIO, TAB5_CAM_XCLK_FREQ_HZ);
  return ESP_OK;
}

static int open_csi_rgb565(uint32_t *out_w, uint32_t *out_h) {
  int fd = open(ESP_VIDEO_MIPI_CSI_DEVICE_NAME, O_RDONLY);
  if (fd < 0) {
    ESP_LOGW(TAG, "open(%s) failed", ESP_VIDEO_MIPI_CSI_DEVICE_NAME);
    return -1;
  }

  struct v4l2_capability cap = {};
  if (ioctl(fd, VIDIOC_QUERYCAP, &cap) == 0) {
    ESP_LOGI(TAG, "video device: driver=%s card=%s", (const char *)cap.driver,
             (const char *)cap.card);
  }

  struct v4l2_format fmt = {};
  fmt.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  if (ioctl(fd, VIDIOC_G_FMT, &fmt) != 0) {
    ESP_LOGW(TAG, "VIDIOC_G_FMT failed");
    close(fd);
    return -1;
  }

  const uint32_t w = fmt.fmt.pix.width;
  const uint32_t h = fmt.fmt.pix.height;
  ESP_LOGI(TAG, "sensor default format: %" PRIu32 "x%" PRIu32 " fourcc=0x%08" PRIx32,
           w, h, fmt.fmt.pix.pixelformat);

  if (fmt.fmt.pix.pixelformat != V4L2_PIX_FMT_RGB565) {
    struct v4l2_format req_fmt = {};
    req_fmt.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    req_fmt.fmt.pix.width = w;
    req_fmt.fmt.pix.height = h;
    req_fmt.fmt.pix.pixelformat = V4L2_PIX_FMT_RGB565;
    if (ioctl(fd, VIDIOC_S_FMT, &req_fmt) != 0) {
      ESP_LOGW(TAG, "VIDIOC_S_FMT(RGB565) failed");
      close(fd);
      return -1;
    }
    if (ioctl(fd, VIDIOC_G_FMT, &fmt) == 0) {
      *out_w = fmt.fmt.pix.width;
      *out_h = fmt.fmt.pix.height;
    } else {
      *out_w = w;
      *out_h = h;
    }
  } else {
    *out_w = w;
    *out_h = h;
  }

  return fd;
}

/* Fast zero-contention integer-strided RGB565 downsampler (avoids PPA lock contention). */
static void downsample_rgb565(const uint16_t *src, uint32_t src_w, uint32_t src_h,
                              uint16_t *dst, uint32_t dst_w, uint32_t dst_h,
                              uint32_t step) {
  for (uint32_t y = 0; y < dst_h; ++y) {
    const uint32_t sy = y * step;
    if (sy >= src_h)
      break;
    const uint16_t *src_row = src + sy * src_w;
    uint16_t *dst_row = dst + y * dst_w;
    for (uint32_t x = 0; x < dst_w; ++x) {
      dst_row[x] = src_row[x * step];
    }
  }
}

typedef struct {
  int fd;
  uint32_t src_w;
  uint32_t src_h;
  uint32_t dst_w;
  uint32_t dst_h;
  uint32_t step;
  uint8_t *cam_bufs[TAB5_CAM_BUF_COUNT];
  uint16_t *small_rgb565;
} face_cam_ctx_t;

static face_cam_ctx_t s_cam_ctx = {};

static void face_track_task(void *arg) {
  face_cam_ctx_t *ctx = static_cast<face_cam_ctx_t *>(arg);

  HumanFaceDetect *detector =
      new HumanFaceDetect(HumanFaceDetect::MSRMNP_S8_V1, false);
  if (!detector) {
    ESP_LOGW(TAG, "failed to create HumanFaceDetect");
    vTaskDelete(NULL);
    return;
  }

  portENTER_CRITICAL(&s_face_mux);
  s_face.ready = true;
  portEXIT_CRITICAL(&s_face_mux);

  ESP_LOGI(TAG, "ready on core %d: CSI %" PRIu32 "x%" PRIu32 " -> %" PRIu32 "x%" PRIu32
                " RGB565 (step=%" PRIu32 "), MSRMNP_S8_V1 loaded",
           (int)xPortGetCoreID(), ctx->src_w, ctx->src_h, ctx->dst_w, ctx->dst_h, ctx->step);

  int64_t last_log_us = esp_timer_get_time();
  uint32_t infer_count = 0;
  int64_t infer_sum_us = 0;

  for (;;) {
    struct v4l2_buffer buf = {};
    buf.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    buf.memory = V4L2_MEMORY_MMAP;
    if (ioctl(ctx->fd, VIDIOC_DQBUF, &buf) != 0) {
      vTaskDelay(pdMS_TO_TICKS(30));
      continue;
    }

    const bool enabled = s_face_enabled.load(std::memory_order_relaxed);
    if (!enabled) {
      (void)ioctl(ctx->fd, VIDIOC_QBUF, &buf);
      portENTER_CRITICAL(&s_face_mux);
      s_face.detected = false;
      portEXIT_CRITICAL(&s_face_mux);
      vTaskDelay(pdMS_TO_TICKS(100));
      continue;
    }

    downsample_rgb565(reinterpret_cast<const uint16_t *>(ctx->cam_bufs[buf.index]),
                      ctx->src_w, ctx->src_h, ctx->small_rgb565, ctx->dst_w, ctx->dst_h,
                      ctx->step);

    /* Immediately return buffer to CSI DMA before running neural inference. */
    (void)ioctl(ctx->fd, VIDIOC_QBUF, &buf);

    dl::image::img_t img = {};
    img.data = ctx->small_rgb565;
    img.width = static_cast<uint16_t>(ctx->dst_w);
    img.height = static_cast<uint16_t>(ctx->dst_h);
    img.pix_type = dl::image::DL_IMAGE_PIX_TYPE_RGB565LE;

    const int64_t t0 = esp_timer_get_time();
    std::list<dl::detect::result_t> &results = detector->run(img);
    const int64_t dt_us = esp_timer_get_time() - t0;
    infer_sum_us += dt_us;
    infer_count++;

    const dl::detect::result_t *best = nullptr;
    int best_area = 0;
    for (const auto &res : results) {
      if (res.score < TAB5_FACE_MIN_SCORE || res.box.size() < 4)
        continue;
      const int area = res.box_area();
      if (area > best_area) {
        best_area = area;
        best = &res;
      }
    }

    const int64_t now_us = esp_timer_get_time();
    if (best != nullptr) {
      const float x1 = static_cast<float>(best->box[0]);
      const float y1 = static_cast<float>(best->box[1]);
      const float x2 = static_cast<float>(best->box[2]);
      const float y2 = static_cast<float>(best->box[3]);

      float cx = 0.5f * (x1 + x2);
      float cy = 0.5f * (y1 + y2);
      float roll = 0.0f;

      if (best->keypoint.size() >= 6) {
        /* 5-point landmarks: (0,1)=eye0, (2,3)=eye1, (4,5)=nose */
        float ex0 = static_cast<float>(best->keypoint[0]);
        float ey0 = static_cast<float>(best->keypoint[1]);
        float ex1 = static_cast<float>(best->keypoint[2]);
        float ey1 = static_cast<float>(best->keypoint[3]);
        const float nx = static_cast<float>(best->keypoint[4]);
        const float ny = static_cast<float>(best->keypoint[5]);

        /* Eye-nose weighted center feels most natural for Live2D eye contact */
        cx = 0.35f * (ex0 + ex1) + 0.30f * nx;
        cy = 0.35f * (ey0 + ey1) + 0.30f * ny;

        if (ex0 > ex1) {
          float tx = ex0; ex0 = ex1; ex1 = tx;
          float ty = ey0; ey0 = ey1; ey1 = ty;
        }
        const float dx = ex1 - ex0;
        const float dy = ey1 - ey0;
        if (dx > 4.0f) {
          const float ang = atan2f(dy, dx);
#if TAB5_FACE_MIRROR_X
          roll = clampf_val(-ang / 0.55f, -1.0f, 1.0f);
#else
          roll = clampf_val(ang / 0.55f, -1.0f, 1.0f);
#endif
        }
      }

#if TAB5_FACE_MIRROR_X
      const float norm_x = clampf_val((0.5f - cx / static_cast<float>(ctx->dst_w)) * 2.0f, -1.0f, 1.0f);
#else
      const float norm_x = clampf_val((cx / static_cast<float>(ctx->dst_w) - 0.5f) * 2.0f, -1.0f, 1.0f);
#endif
      const float norm_y = clampf_val((cy / static_cast<float>(ctx->dst_h) - 0.5f) * 2.0f, -1.0f, 1.0f);
      const float norm_size = clampf_val((y2 - y1) / static_cast<float>(ctx->dst_h), 0.0f, 1.0f);

      portENTER_CRITICAL(&s_face_mux);
      s_face.detected = true;
      s_face.x = norm_x;
      s_face.y = norm_y;
      s_face.roll = roll;
      s_face.size = norm_size;
      s_face.last_seen_us = now_us;
      portEXIT_CRITICAL(&s_face_mux);
    } else {
      portENTER_CRITICAL(&s_face_mux);
      if (s_face.detected && (now_us - s_face.last_seen_us) > TAB5_FACE_STALE_US) {
        s_face.detected = false;
      }
      portEXIT_CRITICAL(&s_face_mux);
    }

    if (now_us - last_log_us >= 5000000LL) {
      face_shared_t snap;
      portENTER_CRITICAL(&s_face_mux);
      snap = s_face;
      portEXIT_CRITICAL(&s_face_mux);
      const float avg_ms = infer_count > 0
                               ? (static_cast<float>(infer_sum_us) / (1000.0f * infer_count))
                               : 0.0f;
      ESP_LOGI(TAG, "avg_infer=%.1fms frames=%" PRIu32 " det=%d x=%.2f y=%.2f roll=%.2f size=%.2f",
               avg_ms, infer_count, snap.detected ? 1 : 0,
               snap.x, snap.y, snap.roll, snap.size);
      last_log_us = now_us;
      infer_count = 0;
      infer_sum_us = 0;
    }

    /* Pace to ~8-10 Hz so Core 1 PPA helper and thermal headroom stay generous. */
    vTaskDelay(pdMS_TO_TICKS(60));
  }
}

extern "C" {

void live2d_face_tab5_start(void) {
  bool expected = false;
  if (!s_task_started.compare_exchange_strong(expected, true)) {
    return;
  }

  /* Run MIPI-CSI + DW-GDMA init on Core 0 (the caller, app_main) so the shared
   * "dw_gdma0" interrupt binds to the same core as MIPI-DSI! */
  vTaskDelay(pdMS_TO_TICKS(500));

  ESP_LOGI(TAG, "initializing Tab5 front camera on core %d...", (int)xPortGetCoreID());
  (void)m5_tab5_set_switch(M5_TAB5_SWITCH_CAMERA, true);
  vTaskDelay(pdMS_TO_TICKS(20));

  if (init_camera_xclk() != ESP_OK) {
    ESP_LOGW(TAG, "camera XCLK init failed; face tracking disabled");
    return;
  }
  vTaskDelay(pdMS_TO_TICKS(40));

  esp_video_init_csi_config_t csi_cfg = {};
  csi_cfg.sccb_config.init_sccb = false;
  csi_cfg.sccb_config.i2c_handle = m5_tab5_i2c();
  csi_cfg.sccb_config.freq = 400000;
  csi_cfg.reset_pin = static_cast<gpio_num_t>(-1);
  csi_cfg.pwdn_pin = static_cast<gpio_num_t>(-1);
  csi_cfg.dont_init_ldo = true;

  esp_video_init_config_t vid_cfg = {};
  vid_cfg.csi = &csi_cfg;

  esp_err_t err = esp_video_init_with_flags(
      &vid_cfg, ESP_VIDEO_INIT_FLAGS_MIPI_CSI | ESP_VIDEO_INIT_FLAGS_ISP);
  if (err != ESP_OK) {
    ESP_LOGW(TAG, "esp_video_init failed (%s); face tracking unavailable",
             esp_err_to_name(err));
    return;
  }

  uint32_t src_w = 0, src_h = 0;
  int fd = open_csi_rgb565(&src_w, &src_h);
  if (fd < 0 || src_w == 0 || src_h == 0) {
    ESP_LOGW(TAG, "failed to open CSI camera in RGB565");
    return;
  }

  struct v4l2_requestbuffers req = {};
  req.count = TAB5_CAM_BUF_COUNT;
  req.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  req.memory = V4L2_MEMORY_MMAP;
  if (ioctl(fd, VIDIOC_REQBUFS, &req) != 0) {
    ESP_LOGW(TAG, "VIDIOC_REQBUFS failed");
    close(fd);
    return;
  }

  memset(&s_cam_ctx, 0, sizeof(s_cam_ctx));
  s_cam_ctx.fd = fd;
  s_cam_ctx.src_w = src_w;
  s_cam_ctx.src_h = src_h;

  for (uint32_t i = 0; i < TAB5_CAM_BUF_COUNT; ++i) {
    struct v4l2_buffer buf = {};
    buf.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    buf.memory = V4L2_MEMORY_MMAP;
    buf.index = i;
    if (ioctl(fd, VIDIOC_QUERYBUF, &buf) != 0) {
      ESP_LOGW(TAG, "VIDIOC_QUERYBUF failed");
      close(fd);
      return;
    }
    s_cam_ctx.cam_bufs[i] = static_cast<uint8_t *>(
        mmap(NULL, buf.length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, buf.m.offset));
    if (!s_cam_ctx.cam_bufs[i] || s_cam_ctx.cam_bufs[i] == MAP_FAILED) {
      ESP_LOGW(TAG, "mmap camera buffer failed");
      close(fd);
      return;
    }
    if (ioctl(fd, VIDIOC_QBUF, &buf) != 0) {
      ESP_LOGW(TAG, "VIDIOC_QBUF failed");
      close(fd);
      return;
    }
  }

  int buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  if (ioctl(fd, VIDIOC_STREAMON, &buf_type) != 0) {
    ESP_LOGW(TAG, "VIDIOC_STREAMON failed");
    close(fd);
    return;
  }

  const uint32_t step = (src_w >= TAB5_FACE_TARGET_W * 2U)
                            ? (src_w / TAB5_FACE_TARGET_W)
                            : 1U;
  s_cam_ctx.step = step;
  s_cam_ctx.dst_w = src_w / step;
  s_cam_ctx.dst_h = src_h / step;
  const size_t small_bytes =
      (size_t)s_cam_ctx.dst_w * (size_t)s_cam_ctx.dst_h * sizeof(uint16_t);
  s_cam_ctx.small_rgb565 = static_cast<uint16_t *>(
      heap_caps_malloc(small_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!s_cam_ctx.small_rgb565) {
    ESP_LOGW(TAG, "failed to allocate %u B PSRAM face buffer",
             (unsigned)small_bytes);
    close(fd);
    return;
  }

  TaskHandle_t handle = NULL;
  BaseType_t ok = xTaskCreatePinnedToCoreWithCaps(
      face_track_task, "tab5_face", TAB5_FACE_TASK_STACK, &s_cam_ctx,
      tskIDLE_PRIORITY + 2, &handle, 1,
      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (ok != pdPASS) {
    ESP_LOGW(TAG, "failed to spawn tab5_face task");
    s_task_started.store(false);
  }
}

void live2d_face_tab5_get_snapshot(live2d_face_snapshot_t *out) {
  if (!out)
    return;
  face_shared_t snap;
  portENTER_CRITICAL(&s_face_mux);
  snap = s_face;
  portEXIT_CRITICAL(&s_face_mux);

  const bool enabled = s_face_enabled.load(std::memory_order_relaxed);
  out->ready = snap.ready;
  out->enabled = enabled;
  out->detected = enabled && snap.detected;
  out->x = snap.x;
  out->y = snap.y;
  out->roll = snap.roll;
  out->size = snap.size;
}

void live2d_face_tab5_set_enabled(bool enabled) {
  s_face_enabled.store(enabled, std::memory_order_relaxed);
  ESP_LOGI(TAG, "face tracking %s by UI", enabled ? "enabled" : "disabled");
}

} /* extern "C" */
