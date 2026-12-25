idf_component_register(
    SRCS "src/stopwatch_chara.c"
    INCLUDE_DIRS "include"
    REQUIRES m5_bsp_stopwatch m5_target_stopwatch pocket_app
    PRIV_REQUIRES driver esp_timer
    REQUIRED_IDF_TARGETS esp32s3
)
if(COMMAND pocket_strict_warnings)
    pocket_strict_warnings(${COMPONENT_LIB})
endif()
