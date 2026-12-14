cmake_minimum_required(VERSION 3.22)

# M5Stack StopWatch (ESP32-S3, 466x466 round AMOLED) Live2D Perceus-UI Oxide Firmware
set(oxide_qjs "${CMAKE_CURRENT_LIST_DIR}/../../vendor/quickjs-oxide/target/release/qjs"
    CACHE FILEPATH "Host quickjs-oxide qjs CLI")
set(oxide_qjsc "${CMAKE_CURRENT_LIST_DIR}/../../vendor/quickjs-oxide/target/release/qjsc"
    CACHE FILEPATH "Host quickjs-oxide qjsc CLI")
set(POCKETJS_OXIDE_CORE_PATH "${CMAKE_CURRENT_LIST_DIR}/../../vendor/quickjs-oxide/core"
    CACHE PATH "Local quickjs-oxide-core crate path")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
include(${CMAKE_CURRENT_LIST_DIR}/../../vendor/m5stack-firmware/platforms/esp-idf/m5_pocket_app/components.cmake)
list(APPEND EXTRA_COMPONENT_DIRS
    "${CMAKE_CURRENT_LIST_DIR}/../../vendor/m5stack-firmware/platforms/esp-idf/m5_bsp_stopwatch")
set(IDF_TARGET esp32s3)
if(M5_POCKET_APP_MODE STREQUAL "OXIDE")
    idf_build_set_property(DEPENDENCIES_LOCK
        "${CMAKE_CURRENT_LIST_DIR}/../../vendor/m5stack-firmware/programs/stopwatch/dependencies.aot.lock")
endif()
idf_build_set_property(MINIMAL_BUILD ON)
project(stopwatch_live2d)
