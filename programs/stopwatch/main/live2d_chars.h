/*
 * SPDX-License-Identifier: MIT
 *
 * Dynamic `.l2d.pak` v1 character pack manager & on-demand SoftAP uploader for
 * M5Stack StopWatch (and Tab5).
 *
 * Storage layout on the existing `storage` FAT partition:
 *   /spiflash/chars/<slug>.l2d.pak
 *   /spiflash/chars/active.txt
 *
 * Index 0 is always the built-in default Mika pack; indices 1..N are external
 * `.l2d.pak` files discovered in `/spiflash/chars/`.
 */
#pragma once

#include "esp_err.h"
#include "m5_pocket/app.h"
#include "m5_pocket/bridge.h"
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Mount `/spiflash` (if needed), scan `.l2d.pak` files in `/spiflash/chars`, and
 * load the persisted active selection index. Call once during boot before
 * starting `m5_pocket_app_start`. */
esp_err_t live2d_chars_init(void);

/* Call from `before_frame` on the app task. Applies any pending character
 * switch (uploading new `PSM_4444`/`PSM_8888` textures via `pocket/textures.h`,
 * freeing previous external textures, and publishing `charRig` / `charMesh0..11`
 * / `charTexHandles` / `charGen` through `m5_pocket_bridge`). */
void live2d_chars_before_frame(m5_pocket_app *app);

/* Handle app requests prefixed with `char` (`char next`, `char prev`,
 * `char select <idx>`, `char ap_start`, `char ap_stop`). Returns true if the
 * request was consumed. Safe to call from `on_request` (internal-stack task). */
bool live2d_chars_handle_request(m5_pocket_app *app,
                                 const m5_pocket_request *request);

#ifdef __cplusplus
}
#endif
