set(UPSTREAM_SW_MAIN "${CMAKE_CURRENT_LIST_DIR}/../../../vendor/m5stack-firmware/programs/stopwatch/main")

idf_component_register(
    SRCS
        "live2d_main.c"
        "live2d_chars.c"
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
        fatfs
        wear_levelling
        vfs
        lwip
        espressif__esp_jpeg
    EMBED_FILES "${UPSTREAM_SW_MAIN}/assets/boot_sfx.bin"
    EMBED_TXTFILES
        "${UPSTREAM_SW_MAIN}/assets/badge_config_ap.html"
        "live2d_upload_ap.html")

set(M5_POCKET_OXIDE_UI_ENTRY
    "${CMAKE_CURRENT_LIST_DIR}/../../../src/stopwatch/app.tsx"
    CACHE FILEPATH "Perceus-UI v1 StopWatch Live2D entry" FORCE)

m5_pocket_app(
    TARGET ${COMPONENT_LIB}
    NAME stopwatch_live2d
    HOST_CONFIG "../../../src/stopwatch/pocket.host.config.ts")
