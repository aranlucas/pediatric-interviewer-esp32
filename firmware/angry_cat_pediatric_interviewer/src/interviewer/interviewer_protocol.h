#pragma once
#include <stddef.h>
#include <stdint.h>

constexpr uint32_t kAudioSampleRate = 24'000;
enum class InterviewerEventType : uint8_t {
  Connected,
  Listening,
  Thinking,
  Evaluating,
  Speaking,
  CandidateTranscript,
  InterviewerPrompt,
  InterviewState,
  Metrics,
  AudioUnavailable,
  ReportReady,
  ReviewReady,
  ReviewUnavailable,
  Complete,
  Stopped,
  Error,
};

constexpr uint8_t kMaximumInterviewScores = 6;

struct DeviceInterviewScore {
  char skillset[96] = {};
  char skill[24] = {};
  uint8_t score = 0;
};

struct DeviceInterviewReport {
  bool ready = false;
  char reportId[40] = {};
  char domain[64] = {};
  char outcome[16] = {};
  uint8_t scoreCount = 0;
  DeviceInterviewScore scores[kMaximumInterviewScores];
};

struct InterviewerEvent {
  InterviewerEventType type = InterviewerEventType::Connected;
  uint8_t questionNumber = 0;
  uint8_t answerCount = 0;
  uint8_t totalQuestions = 6;
  uint32_t latencyMs = 0;
  char phase[16] = {};
  char domain[48] = {};
  char text[384] = {};
};

bool containsSpeech(const uint8_t *data, size_t length);
bool validReportId(const char *value);

enum class MessageKind {
  Ignore,
  AudioConfig,
  Status,
  PlaybackInterrupt,
  TextAck,
  TurnComplete,
  TranscriptStart,
  TranscriptEnd,
  Event
};

struct ServerMessage {
  MessageKind kind = MessageKind::Ignore;
  InterviewerEvent event;
  bool accepted = false;
  bool turnComplete = false;
  bool assistant = false;
  int answerCount = 0;
  int questionNumber = 0;
};

ServerMessage parseServerMessage(const uint8_t *payload, size_t length,
                                 DeviceInterviewReport &report);
