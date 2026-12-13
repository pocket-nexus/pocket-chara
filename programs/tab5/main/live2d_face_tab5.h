/* M5Stack Tab5 front-camera (SC202CS/SC2336 MIPI-CSI) + ESP-DL human_face_detect
 * asynchronous face-tracking bridge for Live2D gaze/head/roll follow. */
#pragma once

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
  bool ready;
  bool enabled;
  bool detected;
  float x;
  float y;
  float roll;
  float size;
} live2d_face_snapshot_t;

/* Starts the low-priority Core 1 background task that initializes the Tab5
 * front camera and runs MSR+MNP face & 5-point landmark detection. */
void live2d_face_tab5_start(void);

/* Non-blocking lock-free-style snapshot of the latest face detection state. */
void live2d_face_tab5_get_snapshot(live2d_face_snapshot_t *out);

/* Enable or disable camera face tracking from the UI toggle. */
void live2d_face_tab5_set_enabled(bool enabled);

#ifdef __cplusplus
}
#endif
