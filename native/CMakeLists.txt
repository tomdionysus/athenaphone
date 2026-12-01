#
# AthenaPhone - Open Source SIP Softphone
#
# Copyright (C) 2026 Tom Cully <mail@tomcully.com>
# Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
#
# The native SIP engine on PJSIP (TODO/pjsip-engine.md). PJSIP, OpenSSL and
# Opus come from tools/build-pjsip.sh; point PJSIP_PREFIX at its output.
cmake_minimum_required(VERSION 3.24)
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
set(PJSIP_PREFIX "${CMAKE_CURRENT_SOURCE_DIR}/../build/pjsip/host" CACHE PATH "Where tools/build-pjsip.sh installed PJSIP")

find_package(Threads REQUIRED)
find_package(PkgConfig REQUIRED)
set(ENV{PKG_CONFIG_PATH} "${PJSIP_PREFIX}/lib/pkgconfig")
pkg_check_modules(PJSIP REQUIRED IMPORTED_TARGET libpjproject)

add_library(engine_warnings INTERFACE)
target_compile_options(engine_warnings INTERFACE -Wall -Wextra -Wpedantic -Wshadow -Wconversion -Wno-sign-conversion)
if(ENGINE_WARNINGS_AS_ERRORS)
  target_compile_options(engine_warnings INTERFACE -Werror)
endif()

# engine-probe: registers and places one call, for settling what PJSIP does
# against a server before the engine depends on it.
add_executable(engine-probe tools/engine_probe.cpp)
# PJSIP is built static, so its private dependencies (OpenSSL, Opus) must be
# linked too: the static flags carry them, the imported target does not.
target_include_directories(engine-probe PRIVATE ${PJSIP_INCLUDE_DIRS})
target_compile_options(engine-probe PRIVATE ${PJSIP_CFLAGS_OTHER})
# OpenSSL and Opus live in their own prefix beside PJSIP's (tools/build-pjsip.sh).
target_link_directories(engine-probe PRIVATE ${PJSIP_STATIC_LIBRARY_DIRS} "${PJSIP_PREFIX}/deps/lib")
target_link_libraries(engine-probe PRIVATE ${PJSIP_STATIC_LIBRARIES} Threads::Threads engine_warnings)
if(APPLE)
  target_link_libraries(engine-probe PRIVATE "-framework AppKit" "-framework Foundation" "-framework Security" "-framework CoreAudio" "-framework AudioToolbox")
endif()
