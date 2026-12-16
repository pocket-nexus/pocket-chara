set(UPSTREAM_TAB5_MAIN "${CMAKE_CURRENT_LIST_DIR}/../../../vendor/m5stack-firmware/programs/tab5/main")
set(POCKET_CHARA_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../..")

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

find_program(POCKET_CHARA_BUN bun HINTS "$ENV{HOME}/.bun/bin" REQUIRED)
file(GLOB_RECURSE _tab5_pure_ts_deps CONFIGURE_DEPENDS
    "${POCKET_CHARA_ROOT}/src/tab5/*.ts"
    "${POCKET_CHARA_ROOT}/src/ui/*.ts"
    "${POCKET_CHARA_ROOT}/src/motion/*.ts"
    "${POCKET_CHARA_ROOT}/src/live2d/*.ts"
    "${POCKET_CHARA_ROOT}/src/shared/*.ts")
set(_tab5_app_bundle "${CMAKE_CURRENT_BINARY_DIR}/pocketjs/tab5_live2d/app.bundle.js")
add_custom_command(
    OUTPUT "${_tab5_app_bundle}"
    COMMAND "${CMAKE_COMMAND}" -E make_directory "${CMAKE_CURRENT_BINARY_DIR}/pocketjs/tab5_live2d"
    COMMAND "${POCKET_CHARA_BUN}" build --bundle --target=browser --format=iife
        "${POCKET_CHARA_ROOT}/src/tab5/app.ts" --outfile "${_tab5_app_bundle}"
    DEPENDS ${_tab5_pure_ts_deps}
    COMMENT "PocketChara: bundling pure PocketJS ui.* Tab5 app"
    VERBATIM)

set(M5_POCKET_OXIDE_UI_ENTRY "" CACHE FILEPATH "Unused (Perceus-UI removed)" FORCE)
set(M5_POCKET_OXIDE_TS_BUNDLE "${_tab5_app_bundle}" CACHE FILEPATH "Pure PocketJS ui.* Tab5 bundle" FORCE)

m5_pocket_app(
    TARGET ${COMPONENT_LIB}
    NAME tab5_live2d
    HOST_CONFIG "../../../src/tab5/pocket.host.config.ts")
