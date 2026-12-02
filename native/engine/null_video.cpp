//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

#include "engine/null_video.h"

#include <pjmedia-videodev/videodev_imp.h>
#include <pjmedia/format.h>

#include <atomic>
#include <cstring>

namespace athenaphone::engine::null_video {

namespace {

std::atomic<std::uint64_t> frame_count{0};

struct Stream {
  pjmedia_vid_dev_stream base;
  pjmedia_vid_dev_param param;
  pj_pool_t* pool;
};

pjmedia_vid_dev_info device_info() {
  pjmedia_vid_dev_info info;
  std::memset(&info, 0, sizeof(info));
  std::strncpy(info.name, "Null renderer", sizeof(info.name) - 1);
  std::strncpy(info.driver, driver, sizeof(info.driver) - 1);
  info.dir = PJMEDIA_DIR_RENDER;
  info.has_callback = PJ_FALSE;
  info.caps = PJMEDIA_VID_DEV_CAP_FORMAT | PJMEDIA_VID_DEV_CAP_OUTPUT_HIDE | PJMEDIA_VID_DEV_CAP_OUTPUT_WINDOW_FLAGS |
              PJMEDIA_VID_DEV_CAP_OUTPUT_WINDOW;
  info.fmt_cnt = 1;
  pjmedia_format_init_video(&info.fmt[0], PJMEDIA_FORMAT_I420, 640, 480, 25, 1);
  return info;
}

pj_status_t stream_get_param(pjmedia_vid_dev_stream* stream, pjmedia_vid_dev_param* param) {
  *param = reinterpret_cast<Stream*>(stream)->param;
  return PJ_SUCCESS;
}

pj_status_t stream_get_cap(pjmedia_vid_dev_stream*, pjmedia_vid_dev_cap, void*) { return PJMEDIA_EVID_INVCAP; }

// Showing, hiding, flags, a window and a new format all mean nothing here.
pj_status_t stream_set_cap(pjmedia_vid_dev_stream* stream, pjmedia_vid_dev_cap cap, const void* value) {
  if (cap == PJMEDIA_VID_DEV_CAP_FORMAT) reinterpret_cast<Stream*>(stream)->param.fmt = *static_cast<const pjmedia_format*>(value);
  return PJ_SUCCESS;
}

pj_status_t stream_start(pjmedia_vid_dev_stream*) { return PJ_SUCCESS; }

pj_status_t stream_put_frame(pjmedia_vid_dev_stream*, const pjmedia_frame* frame) {
  if (frame->type == PJMEDIA_FRAME_TYPE_VIDEO && frame->size > 0) frame_count.fetch_add(1, std::memory_order_relaxed);
  return PJ_SUCCESS;
}

pj_status_t stream_stop(pjmedia_vid_dev_stream*) { return PJ_SUCCESS; }

pj_status_t stream_destroy(pjmedia_vid_dev_stream* stream) {
  pj_pool_release(reinterpret_cast<Stream*>(stream)->pool);
  return PJ_SUCCESS;
}

pjmedia_vid_dev_stream_op stream_op = {&stream_get_param, &stream_get_cap, &stream_set_cap, &stream_start, nullptr, &stream_put_frame,
                                       &stream_stop, &stream_destroy};

struct Factory {
  pjmedia_vid_dev_factory base;
  pj_pool_factory* pool_factory;
};

pj_status_t factory_init(pjmedia_vid_dev_factory*) { return PJ_SUCCESS; }

// The factory lives as long as the process; PJSIP's shutdown has nothing to
// free.
pj_status_t factory_destroy(pjmedia_vid_dev_factory*) { return PJ_SUCCESS; }

unsigned factory_get_dev_count(pjmedia_vid_dev_factory*) { return 1; }

pj_status_t factory_get_dev_info(pjmedia_vid_dev_factory*, unsigned index, pjmedia_vid_dev_info* info) {
  if (index != 0) return PJMEDIA_EVID_INVDEV;
  *info = device_info();
  return PJ_SUCCESS;
}

pj_status_t factory_default_param(pj_pool_t*, pjmedia_vid_dev_factory*, unsigned index, pjmedia_vid_dev_param* param) {
  if (index != 0) return PJMEDIA_EVID_INVDEV;
  std::memset(param, 0, sizeof(*param));
  pjmedia_vid_dev_info info = device_info();
  param->dir = PJMEDIA_DIR_RENDER;
  param->cap_id = PJMEDIA_VID_INVALID_DEV;
  param->rend_id = static_cast<pjmedia_vid_dev_index>(index);
  param->flags = PJMEDIA_VID_DEV_CAP_FORMAT;
  param->clock_rate = 90000;
  param->fmt = info.fmt[0];
  return PJ_SUCCESS;
}

pj_status_t factory_create_stream(pjmedia_vid_dev_factory* factory, pjmedia_vid_dev_param* param, const pjmedia_vid_dev_cb*, void*,
                                  pjmedia_vid_dev_stream** result) {
  if (param->dir != PJMEDIA_DIR_RENDER) return PJ_EINVAL;
  pj_pool_t* pool = pj_pool_create(reinterpret_cast<Factory*>(factory)->pool_factory, "nullvid", 512, 512, nullptr);
  if (!pool) return PJ_ENOMEM;
  auto* stream = static_cast<Stream*>(pj_pool_zalloc(pool, sizeof(Stream)));
  stream->pool = pool;
  stream->param = *param;
  stream->base.op = &stream_op;
  *result = &stream->base;
  return PJ_SUCCESS;
}

pj_status_t factory_refresh(pjmedia_vid_dev_factory*) { return PJ_SUCCESS; }

pjmedia_vid_dev_factory_op factory_op = {&factory_init,         &factory_destroy,       &factory_get_dev_count, &factory_get_dev_info,
                                         &factory_default_param, &factory_create_stream, &factory_refresh};

Factory factory;

}  // namespace

bool register_renderer() {
  factory.base.op = &factory_op;
  factory.pool_factory = pjmedia_get_vid_subsys()->pf;
  return pjmedia_vid_register_factory(nullptr, &factory.base) == PJ_SUCCESS;
}

std::uint64_t frames_rendered() { return frame_count.load(std::memory_order_relaxed); }

}  // namespace athenaphone::engine::null_video
