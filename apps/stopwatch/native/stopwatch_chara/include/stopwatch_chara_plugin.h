/* SPDX-License-Identifier: Apache-2.0 */
#pragma once

#include "pocket_app/app.h"
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void stopwatch_chara_plugin_init(void);
void stopwatch_chara_plugin_before_frame(void *context);
void stopwatch_chara_plugin_on_request(void *context,
                                       const pocket_app_request *request);
uint32_t stopwatch_chara_plugin_buttons(void *context);

#ifdef __cplusplus
}
#endif
