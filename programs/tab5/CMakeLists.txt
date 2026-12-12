cmake_minimum_required(VERSION 3.22)

# M5Stack Tab5 (ESP32-P4, 640x360 @2x = 1280x720 MIPI-DSI) Live2D Perceus-UI Oxide Firmware
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
include(${CMAKE_CURRENT_LIST_DIR}/../../vendor/m5stack-firmware/platforms/esp-idf/m5_pocket_app/components.cmake)
list(APPEND EXTRA_COMPONENT_DIRS
    "${CMAKE_CURRENT_LIST_DIR}/../../vendor/m5stack-firmware/platforms/esp-idf/m5_bsp_tab5")
set(IDF_TARGET esp32p4)
if(SDKCONFIG_DEFAULTS MATCHES "sdkconfig\\.(aot|oxide)")
    idf_build_set_property(DEPENDENCIES_LOCK
        "${CMAKE_CURRENT_LIST_DIR}/../../vendor/m5stack-firmware/programs/tab5/dependencies.aot.lock")
endif()
idf_build_set_property(MINIMAL_BUILD ON)
project(tab5_live2d)
