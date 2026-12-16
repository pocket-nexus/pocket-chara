/*
 * SPDX-License-Identifier: MIT
 *
 * Pull-on-Demand Sync & QR Wi-Fi Captive Portal provisioning for StopWatch.
 *
 * Design:
 *   - No BLE stack (saves ~50 KiB internal SRAM; zero native phone app needed).
 *   - Wi-Fi stays OFF during normal rendering and powers down immediately after
 *     sync completes (`esp_wifi_stop()`).
 *   - Bridge inputs/outputs:
 *       requests: `sync now`, `sync wifi_qr`, `sync cancel`
 *       values:   `syncState`, `syncMsg`, `syncQr`, `syncWifiSsid`, `syncHasWifi`
 */
#pragma once

#include "esp_err.h"
#include "m5_pocket/app.h"
#include "m5_pocket/bridge.h"
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t live2d_sync_init(void);
void live2d_sync_before_frame(void);
bool live2d_sync_handle_request(m5_pocket_app *app,
                                const m5_pocket_request *request);

#ifdef __cplusplus
}
#endif
