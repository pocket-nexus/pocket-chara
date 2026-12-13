#pragma once

#include "esp_err.h"
#include "m5_pocket/app.h"
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t live2d_chars_tab5_init(void);
void live2d_chars_tab5_before_frame(m5_pocket_app *app);
bool live2d_chars_tab5_handle_request(m5_pocket_app *app,
                                      const m5_pocket_request *request);

#ifdef __cplusplus
}
#endif
