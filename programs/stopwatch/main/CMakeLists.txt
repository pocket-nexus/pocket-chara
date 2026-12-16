set(UPSTREAM_SW_MAIN "${CMAKE_CURRENT_LIST_DIR}/../../../vendor/m5stack-firmware/programs/stopwatch/main")
set(POCKET_CHARA_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../..")

idf_component_register(
    SRCS
        "live2d_main.c"
        "live2d_chars.c"
        "live2d_sync.c"
        "${UPSTREAM_SW_MAIN}/services.c"
        "${UPSTREAM_SW_MAIN}/spectrum.c"
        "${UPSTREAM_SW_MAIN}/badge.c"
    INCLUDE_DIRS "${CMAKE_CURRENT_LIST_DIR}" "${UPSTREAM_SW_MAIN}"
    REQUIRES m5_pocket_app m5_bsp_stopwatch
    PRIV_REQUIRES
        nvs_flash
        esp_timer
        esp_rom
        freertos
        log
        heap
        esp_wifi
        esp_netif
        esp_event
        esp_http_server
        esp_http_client
        mbedtls
        fatfs
        wear_levelling
        vfs
        lwip
        espressif__esp_jpeg
    EMBED_FILES "${UPSTREAM_SW_MAIN}/assets/boot_sfx.bin"
    EMBED_TXTFILES
        "${UPSTREAM_SW_MAIN}/assets/badge_config_ap.html"
        "live2d_upload_ap.html")

find_program(POCKET_CHARA_BUN bun HINTS "$ENV{HOME}/.bun/bin" REQUIRED)
file(GLOB_RECURSE _sw_pure_ts_deps CONFIGURE_DEPENDS
    "${POCKET_CHARA_ROOT}/src/stopwatch/*.ts"
    "${POCKET_CHARA_ROOT}/src/ui/*.ts"
    "${POCKET_CHARA_ROOT}/src/motion/*.ts"
    "${POCKET_CHARA_ROOT}/src/live2d/*.ts"
    "${POCKET_CHARA_ROOT}/src/shared/*.ts")
set(_sw_app_bundle "${CMAKE_CURRENT_BINARY_DIR}/pocketjs/stopwatch_live2d/app.bundle.js")
add_custom_command(
    OUTPUT "${_sw_app_bundle}"
    COMMAND "${CMAKE_COMMAND}" -E make_directory "${CMAKE_CURRENT_BINARY_DIR}/pocketjs/stopwatch_live2d"
    COMMAND "${POCKET_CHARA_BUN}" build --bundle --target=browser --format=iife
        "${POCKET_CHARA_ROOT}/src/stopwatch/app.ts" --outfile "${_sw_app_bundle}"
    DEPENDS ${_sw_pure_ts_deps}
    COMMENT "PocketChara: bundling pure PocketJS ui.* StopWatch app"
    VERBATIM)

set(M5_POCKET_OXIDE_UI_ENTRY "" CACHE FILEPATH "Unused (Perceus-UI removed)" FORCE)
set(M5_POCKET_OXIDE_TS_BUNDLE "${_sw_app_bundle}" CACHE FILEPATH "Pure PocketJS ui.* StopWatch bundle" FORCE)

m5_pocket_app(
    TARGET ${COMPONENT_LIB}
    NAME stopwatch_live2d
    HOST_CONFIG "../../../src/stopwatch/pocket.host.config.ts")
