set(UPSTREAM_TAB5_MAIN "${CMAKE_CURRENT_LIST_DIR}/../../../vendor/m5stack-firmware/programs/tab5/main")

idf_component_register(
    SRCS
        "${UPSTREAM_TAB5_MAIN}/main.c"
        "${UPSTREAM_TAB5_MAIN}/services.c"
    INCLUDE_DIRS "${UPSTREAM_TAB5_MAIN}"
    REQUIRES m5_pocket_app m5_bsp_tab5
    PRIV_REQUIRES
        nvs_flash
        esp_timer
        freertos
        log
        heap)

set(M5_POCKET_OXIDE_UI_ENTRY
    "${CMAKE_CURRENT_LIST_DIR}/../../../src/tab5/app.tsx"
    CACHE FILEPATH "Perceus-UI v1 Tab5 Live2D entry" FORCE)

m5_pocket_app(
    TARGET ${COMPONENT_LIB}
    NAME tab5_live2d
    HOST_CONFIG "../../../src/tab5/pocket.host.config.ts")
