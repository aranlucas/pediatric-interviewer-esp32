#pragma once

#include "interviewer_protocol.h"
#include <Arduino.h>
#include <atomic>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>

class AngryCatAudio;

#if defined(ANGRY_CAT_SIMULATOR_LIVE)
// One command-prefix space, up to 1,000 Worker-accepted characters, and NUL.
constexpr size_t kSimulatorTextAnswerBytes = 1002;
struct SimulatorTextAnswer {
  char text[kSimulatorTextAnswerBytes] = {};
};
#endif

class InterviewerClient {
public:
  bool isConfigured() const;
  bool runSession(AngryCatAudio &audio, const char *topicId,
                  QueueHandle_t eventQueue, std::atomic_bool &stopRequested,
                  std::atomic_bool &commitTurnRequested,
                  QueueHandle_t simulatorTextAnswerQueue = nullptr);
  const DeviceInterviewReport &report() const { return report_; }
  void clearReport();
#if defined(ANGRY_CAT_SIMULATOR)
  static bool runPlaybackBufferSelfTest();
#endif

private:
  DeviceInterviewReport report_;
};
