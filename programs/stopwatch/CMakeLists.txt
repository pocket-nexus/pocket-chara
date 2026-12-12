cmake_minimum_required(VERSION 3.22)

# M5Stack StopWatch (ESP32-S3, 466x466 round AMOLED) Live2D Perceus-UI Oxide Firmware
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
