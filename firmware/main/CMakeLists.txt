# ESP-SDR, adapted for Airtrace on 2026-12-27. GPL-3.0-or-later.
set(target_dir "targets/esp32s3")
idf_component_register(
    SRCS "${target_dir}/receiver.c" "${target_dir}/s3_fft_rnd.S"
         "${target_dir}/s3_unpack.S" "${target_dir}/s3_core1.S" "${target_dir}/s3_firdot.S"
         common/burst_serial.c common/burst_gpio.c common/burst_version.c
         common/spectrum_stats.c common/rx_recalibration.c common/rx_calibration_state.c
         common/rx_gain_verify.c common/ring_capture.c
         poe/network.c poe/update.c poe/wifi_counts.c
    LDFRAGMENTS "${target_dir}/linker.lf"
    PRIV_INCLUDE_DIRS common poe "${target_dir}" diagnostics
    REQUIRES esp_driver_gpio esp_hw_support esp_phy esp_wifi nvs_flash esp_timer
             esp_driver_uart esp-dsp esp_driver_usb_serial_jtag w5500_driver
             espressif__w5500 esp_eth esp_netif esp_driver_spi app_update
             esp_http_server mbedtls esp_psram)

target_compile_definitions(${COMPONENT_LIB} PRIVATE ESP_SDR_POE=1)
if(AIRTRACE_WIDEBAND)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE AIRTRACE_WIDEBAND=1)
endif()
target_add_binary_data(${COMPONENT_LIB} "${PROJECT_DIR}/keys/update.der" BINARY)

idf_build_get_property(version_python PYTHON)
set(version_header "${CMAKE_CURRENT_BINARY_DIR}/generated/build_version.h")
add_custom_target(esp_sdr_build_version
    COMMAND "${version_python}" "${PROJECT_DIR}/tools/generate_version.py"
        --root "${PROJECT_DIR}" --profile "${IDF_TARGET}" --output "${version_header}"
    BYPRODUCTS "${version_header}"
    VERBATIM)
add_dependencies(${COMPONENT_LIB} esp_sdr_build_version)
target_include_directories(${COMPONENT_LIB} PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/generated")

target_link_options(${COMPONENT_LIB} INTERFACE
    "-T${CMAKE_CURRENT_LIST_DIR}/${target_dir}/sram_guard.ld"
    "-Wl,--wrap=chip_v7_set_chan_ana" "-Wl,--wrap=set_rx_gain_table")
include("common/rx_calibration_link.cmake")
