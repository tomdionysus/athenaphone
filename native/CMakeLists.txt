#
# AthenaPhone - Open Source SIP Softphone
#
# Copyright (C) 2026 Tom Cully <mail@tomcully.com>
# Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
#
# The native SIP engine on PJSIP (TODO/pjsip-engine.md). PJSIP, OpenSSL, Opus
# and libvpx come from tools/build-pjsip.sh; point PJSIP_PREFIX at its output.
# 3.22 is the Android SDK's CMake, which Gradle uses for android/engine.
cmake_minimum_required(VERSION 3.22)
project(athenaphone_engine VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR})
if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()

option(ENGINE_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)
if(ANDROID)
  set(PJSIP_DEFAULT_PREFIX "${CMAKE_CURRENT_SOURCE_DIR}/../build/pjsip/android-${ANDROID_ABI}")
else()
  set(PJSIP_DEFAULT_PREFIX "${CMAKE_CURRENT_SOURCE_DIR}/../build/pjsip/host")
endif()
set(PJSIP_PREFIX "${PJSIP_DEFAULT_PREFIX}" CACHE PATH "Where tools/build-pjsip.sh installed PJSIP")

find_package(Threads REQUIRED)
if(NOT ANDROID)
  find_package(PkgConfig REQUIRED)
  set(ENV{PKG_CONFIG_PATH} "${PJSIP_PREFIX}/lib/pkgconfig")
  pkg_check_modules(PJSIP REQUIRED IMPORTED_TARGET libpjproject)
endif()

add_library(engine_warnings INTERFACE)
target_compile_options(engine_warnings INTERFACE -Wall -Wextra -Wpedantic -Wshadow -Wconversion -Wno-sign-conversion)
if(ENGINE_WARNINGS_AS_ERRORS)
  target_compile_options(engine_warnings INTERFACE -Werror)
endif()

option(ENGINE_BUILD_TESTING "Build engine_tests (GoogleTest)" OFF)
option(ENGINE_BUILD_NODE "Build the engine for Node (engine.node), for the live test suites" OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# PJSIP, built static: its private dependencies (OpenSSL, Opus, libvpx) must be
# linked too. The static flags carry them, the imported target does not, and
# they live in their own prefix beside PJSIP's (tools/build-pjsip.sh).
add_library(engine_pjsip INTERFACE)
if(ANDROID)
  # Under Gradle there may be no pkg-config: name what it would have given.
  # A linker group spares getting the static libraries' order right.
  file(GLOB PJSIP_ANDROID_LIBRARIES "${PJSIP_PREFIX}/lib/*.a" "${PJSIP_PREFIX}/deps/lib/*.a")
  if(NOT PJSIP_ANDROID_LIBRARIES)
    message(FATAL_ERROR "No PJSIP under ${PJSIP_PREFIX}: run tools/build-pjsip.sh android ${ANDROID_ABI}")
  endif()
  target_include_directories(engine_pjsip INTERFACE "${PJSIP_PREFIX}/include" "${PJSIP_PREFIX}/deps/include")
  target_compile_definitions(engine_pjsip INTERFACE PJ_AUTOCONF=1 PJ_IS_BIG_ENDIAN=0 PJ_IS_LITTLE_ENDIAN=1)
  target_link_libraries(engine_pjsip INTERFACE "-Wl,--start-group" ${PJSIP_ANDROID_LIBRARIES} "-Wl,--end-group" OpenSLES mediandk EGL GLESv2 log android m)
else()
  target_include_directories(engine_pjsip INTERFACE ${PJSIP_INCLUDE_DIRS})
  target_compile_options(engine_pjsip INTERFACE ${PJSIP_CFLAGS_OTHER})
  target_link_directories(engine_pjsip INTERFACE ${PJSIP_STATIC_LIBRARY_DIRS} "${PJSIP_PREFIX}/deps/lib")
  target_link_libraries(engine_pjsip INTERFACE ${PJSIP_STATIC_LIBRARIES} Threads::Threads)
endif()
if(APPLE)
  # CMake splits pkg-config's "-framework X" pairs, so they are named here:
  # audio, and the camera, Metal renderer and VideoToolbox of PJSIP's video.
  target_link_libraries(
    engine_pjsip
    INTERFACE "-framework AppKit" "-framework Foundation" "-framework Security" "-framework CoreAudio" "-framework AudioToolbox"
              "-framework AVFoundation" "-framework CoreGraphics" "-framework QuartzCore" "-framework CoreVideo" "-framework CoreMedia"
              "-framework Metal" "-framework MetalKit" "-framework VideoToolbox")
endif()

# The engine core.
add_library(engine engine/account.cpp engine/engine.cpp engine/null_video.cpp engine/websocket.cpp)
target_include_directories(engine PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(engine PUBLIC engine_pjsip PRIVATE engine_warnings)

if(ANDROID)
  # libathenaphone_engine.so, loaded by com.athenaphone.engine.PjsipEngine.
  add_library(athenaphone_engine SHARED android/engine_jni.cpp)
  target_link_libraries(athenaphone_engine PRIVATE engine engine_warnings)
  return()
endif()

# engine-probe: registers and places one call, for settling what PJSIP does
# against a server before the engine depends on it.
add_executable(engine-probe tools/engine_probe.cpp engine/null_video.cpp)
target_include_directories(engine-probe PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(engine-probe PRIVATE engine_pjsip engine_warnings)

if(ENGINE_BUILD_NODE)
  # Node's own headers, beside the node binary that will load the module.
  execute_process(COMMAND node -p "require('path').resolve(process.execPath, '../../include/node')" OUTPUT_VARIABLE NODE_INCLUDE_DIR
                  OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
  add_library(engine_node MODULE node/engine_node.cpp)
  set_target_properties(engine_node PROPERTIES PREFIX "" SUFFIX ".node" OUTPUT_NAME engine)
  target_include_directories(engine_node PRIVATE ${NODE_INCLUDE_DIR})
  target_link_libraries(engine_node PRIVATE engine engine_warnings)
  if(APPLE)
    # Node provides the N-API symbols when it loads the module.
    target_link_options(engine_node PRIVATE -undefined dynamic_lookup)
  endif()
endif()

if(ENGINE_BUILD_TESTING)
  find_package(GTest CONFIG REQUIRED)
  add_executable(engine_tests engine/test/account_test.cpp engine/test/registration_test.cpp engine/test/calls_test.cpp
                              engine/test/encryption_test.cpp engine/test/inbound_test.cpp
                              engine/test/dtmf_test.cpp engine/test/stun_test.cpp engine/test/video_test.cpp
                              engine/test/websocket_test.cpp)
  target_compile_definitions(engine_tests PRIVATE ENGINE_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}" ENGINE_PROBE_PATH="$<TARGET_FILE:engine-probe>")
  add_dependencies(engine_tests engine-probe)
  target_link_libraries(engine_tests PRIVATE engine GTest::gtest_main engine_warnings)
endif()
