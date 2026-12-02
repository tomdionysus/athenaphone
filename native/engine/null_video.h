//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// A video renderer that shows nothing and counts what it is given, for tests
// and machines without a display. pjsua needs a renderer for every window,
// the camera's preview included, and a build without a display has none.

#pragma once

#include <cstdint>

namespace athenaphone::engine::null_video {

// The renderer's driver name, as PJSIP lists it.
inline constexpr const char* driver = "AthenaNull";

// Add the renderer to PJSIP's video devices. Call once pjsua has started;
// returns false when PJSIP refuses it.
bool register_renderer();

// Frames decoded and handed to any null renderer since the process began.
std::uint64_t frames_rendered();

}  // namespace athenaphone::engine::null_video
