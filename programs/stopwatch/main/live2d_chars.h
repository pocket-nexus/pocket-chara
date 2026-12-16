/*
 * SPDX-License-Identifier: MIT
 *
 * Dynamic content pack manager for M5Stack StopWatch (and Tab5):
 *   - `/spiflash/chars/<slug>.l2d.pak`    (L2DP v1 character packs)
 *   - `/spiflash/scenes/<slug>.scene.pak` (SCNP v1 background + foreground packs)
 *   - `/spiflash/motions/<slug>.mot.pak`  (MOTP v1 OXBC v5 Modern TS motion packs)
 *
 * Index 0 is always the built-in default Mika character pack; indices 1..N are
 * external `.l2d.pak` files discovered in `/spiflash/chars/`.
 */
#pragma once

#include "esp_err.h"
#include "m5_pocket/app.h"
#include "m5_pocket/bridge.h"
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Mount `/spiflash` (if needed), ensure `/chars`, `/scenes`, `/motions` dirs,
 * scan installed packs, and load the persisted active selection. Call once
 * during boot before `m5_pocket_app_start`. */
esp_err_t live2d_chars_init(void);

/* Call from `before_frame` on the app task. Applies pending character switches,
 * dynamic `.scene.pak` loads, and hot-evaluates `.mot.pak` files in
 * `/spiflash/motions` into the live QuickJS-Oxide runtime. */
void live2d_chars_before_frame(m5_pocket_app *app);

/* Handle app requests prefixed with `char` or `scene`. Returns true if consumed. */
bool live2d_chars_handle_request(m5_pocket_app *app,
                                 const m5_pocket_request *request);

/* Rescan `/spiflash/{chars,scenes,motions}` after Pull-on-Demand Sync and queue
 * hot-reload on the next frame (optionally selecting a character/scene by name).
 * Safe to call from any task with an internal-RAM stack. */
void live2d_chars_request_reload(const char *select_char,
                                 const char *select_scene);

/* Ensure the legacy character-upload SoftAP is stopped before Wi-Fi STA/Sync. */
void live2d_chars_stop_ap(void);

/* Returns true if `/spiflash` FATFS is mounted and writable. */
bool live2d_chars_storage_ready(void);

#ifdef __cplusplus
}
#endif
