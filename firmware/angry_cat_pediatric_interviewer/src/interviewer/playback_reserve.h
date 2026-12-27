#pragma once

#include "interviewer_protocol.h"

// Two 100 ms Worker frames absorb one frame of jitter. Like OpenAI Live's
// playout buffer, cap the wait at the duration of the reserve itself.
class PlaybackReserve {
public:
  static constexpr uint32_t kDurationMs = 200;
  static constexpr size_t kBytes =
      kAudioSampleRate * sizeof(int16_t) * kDurationMs / 1000;

  // Called only by the speaker task while idle, including after an underrun.
  bool ready(size_t bytes, bool ending, uint32_t now) {
    if (bytes == 0) {
      waiting_ = false;
      return false;
    }
    if (!waiting_) {
      firstMs_ = now;
      waiting_ = true;
    }
    if (!ending && bytes < kBytes && elapsedMs(now) < kDurationMs)
      return false;
    waiting_ = false;
    return true;
  }

  uint32_t elapsedMs(uint32_t now) const { return now - firstMs_; }

private:
  bool waiting_ = false;
  uint32_t firstMs_ = 0;
};
