set(UPSTREAM_TAB5_MAIN "${CMAKE_CURRENT_LIST_DIR}/../../../vendor/m5stack-firmware/programs/tab5/main")

idf_component_register(
    SRCS
        "live2d_main.c"
        "live2d_chars_tab5.c"
        "live2d_face_tab5.cpp"
        "${UPSTREAM_TAB5_MAIN}/services.c"
        "${UPSTREAM_TAB5_MAIN}/sound.c"
    INCLUDE_DIRS "${CMAKE_CURRENT_LIST_DIR}" "${UPSTREAM_TAB5_MAIN}"
    REQUIRES m5_pocket_app m5_bsp_tab5
    PRIV_REQUIRES
        esp_driver_dma
        esp_driver_gpio
        esp_driver_ledc
        esp_lcd
        esp_mm
        esp_rom
        esp_timer
        esp_video
        human_face_detect
        fatfs
        wear_levelling
        heap
        log
        vfs
    EMBED_FILES
        "${UPSTREAM_TAB5_MAIN}/../audio/startup_sfx.mp3"
        "${UPSTREAM_TAB5_MAIN}/../audio/shutdown_sfx.mp3"
        "${UPSTREAM_TAB5_MAIN}/../audio/canon_in_d.mp3")

set(M5_POCKET_OXIDE_UI_ENTRY
    "${CMAKE_CURRENT_LIST_DIR}/../../../src/tab5/app.tsx"
    CACHE FILEPATH "Perceus-UI v1 Tab5 Live2D entry" FORCE)

m5_pocket_app(
    TARGET ${COMPONENT_LIB}
    NAME tab5_live2d
    HOST_CONFIG "../../../src/tab5/pocket.host.config.ts")
