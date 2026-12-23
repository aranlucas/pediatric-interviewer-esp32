#include "interviewer_protocol.h"
#include <ArduinoJson.h>
#include <algorithm>
#include <ctype.h>
#include <stdio.h>
#include <string.h>

constexpr int32_t kSpeechRmsThreshold = 1'100;

bool containsSpeech(const uint8_t *data, size_t length) {
  if (data == nullptr || length < sizeof(int16_t))
    return false;
  const size_t sampleCount = length / sizeof(int16_t);
  uint64_t sumSquares = 0;
  for (size_t index = 0; index < sampleCount; ++index) {
    int16_t sample;
    memcpy(&sample, data + index * sizeof(sample), sizeof(sample));
    sumSquares += static_cast<uint64_t>(sample * sample);
  }
  return sumSquares > static_cast<uint64_t>(kSpeechRmsThreshold) *
                          kSpeechRmsThreshold * sampleCount;
}

bool validReportId(const char *value) {
  if (value == nullptr || strlen(value) != 36)
    return false;
  for (size_t index = 0; index < 36; ++index) {
    const bool separator =
        index == 8 || index == 13 || index == 18 || index == 23;
    if (separator ? value[index] != '-'
                  : !isxdigit(static_cast<unsigned char>(value[index])))
      return false;
  }
  return true;
}

static uint8_t boundedCount(int value, int minimum = 0) {
  return std::clamp(value, minimum, 255);
}

ServerMessage parseServerMessage(const uint8_t *payload, size_t length,
                                 DeviceInterviewReport &report) {
  ServerMessage result;
  JsonDocument document;
  if (deserializeJson(document, payload, length))
    return result;
  InterviewerEvent &event = result.event;
  const char *type = document["type"] | "";
  if (strcmp(type, "audio_config") == 0) {
    result.kind = MessageKind::AudioConfig;
    result.accepted = strcmp(document["format"] | "", "pcm16") == 0 &&
                      (document["sampleRate"] | 0) == kAudioSampleRate;
  } else if (strcmp(type, "status") == 0) {
    result.kind = MessageKind::Status;
    snprintf(event.phase, sizeof(event.phase), "%s", document["status"] | "");
  } else if (strcmp(type, "playback_interrupt") == 0) {
    result.kind = MessageKind::PlaybackInterrupt;
  } else if (strcmp(type, "candidate_text_ack") == 0) {
    result.kind = MessageKind::TextAck;
    result.accepted = document["accepted"] | false;
    result.turnComplete = document["turnComplete"] | false;
    snprintf(event.text, sizeof(event.text), "%s", document["reason"] | "none");
  } else if (strcmp(type, "turn_complete") == 0) {
    result.kind = MessageKind::TurnComplete;
    result.answerCount = document["answerCount"] | 0;
    result.questionNumber = document["questionNumber"] | 0;
  } else if (strcmp(type, "transcript") == 0 &&
             strcmp(document["role"] | "", "user") == 0) {
    result.kind = MessageKind::Event;
    event.type = InterviewerEventType::CandidateTranscript;
    snprintf(event.text, sizeof(event.text), "%s", document["text"] | "");
  } else if (strcmp(type, "transcript_start") == 0) {
    result.kind = MessageKind::TranscriptStart;
    result.assistant = strcmp(document["role"] | "", "assistant") == 0;
  } else if (strcmp(type, "transcript_end") == 0) {
    result.kind = MessageKind::TranscriptEnd;
    event.type = InterviewerEventType::InterviewerPrompt;
    snprintf(event.text, sizeof(event.text), "%s", document["text"] | "");
  } else if (strcmp(type, "interview_state") == 0) {
    result.kind = MessageKind::Event;
    event.type = InterviewerEventType::InterviewState;
    event.questionNumber = boundedCount(document["questionNumber"] | 0);
    event.answerCount = boundedCount(document["answerCount"] | 0);
    event.totalQuestions = boundedCount(document["totalQuestions"] | 6, 1);
    snprintf(event.phase, sizeof(event.phase), "%s", document["phase"] | "");
    snprintf(event.domain, sizeof(event.domain), "%s", document["domain"] | "");
    snprintf(event.text, sizeof(event.text), "%s", document["question"] | "");
  } else if (strcmp(type, "metrics") == 0) {
    result.kind = MessageKind::Event;
    event.type = InterviewerEventType::Metrics;
    event.latencyMs = document["total_ms"] | 0;
  } else if (strcmp(type, "interview_report") == 0) {
    event.type = InterviewerEventType::ReportReady;
    snprintf(event.phase, sizeof(event.phase), "%s", document["outcome"] | "");
    snprintf(event.text, sizeof(event.text), "%s", document["reportId"] | "");
    if (!validReportId(event.text) || report.ready)
      return result;
    JsonArrayConst scores = document["scoreSummary"].as<JsonArrayConst>();
    if (!scores.size() || scores.size() > kMaximumInterviewScores)
      return result;
    report.scoreCount = 0;
    for (JsonObjectConst item : scores) {
      const int value = item["score"] | 0;
      if (value < 1 || value > 3)
        return result;
      DeviceInterviewScore &score = report.scores[report.scoreCount++];
      score.score = static_cast<uint8_t>(value);
      snprintf(score.skillset, sizeof(score.skillset), "%s",
               item["skillset"] | "");
      snprintf(score.skill, sizeof(score.skill), "%s", item["skill"] | "");
    }
    snprintf(report.domain, sizeof(report.domain), "%s",
             document["domain"] | "");
    snprintf(report.reportId, sizeof(report.reportId), "%.36s", event.text);
    snprintf(report.outcome, sizeof(report.outcome), "%s", event.phase);
    report.ready = true;
    result.kind = MessageKind::Event;
  } else if (strcmp(type, "error") == 0) {
    const char *message = document["message"] | "Cloudflare voice error.";
    const bool speechOnly = strstr(message, "Aura") != nullptr ||
                            strstr(message, "TTS") != nullptr ||
                            strstr(message, "neurons") != nullptr;
    result.kind = MessageKind::Event;
    event.type = speechOnly ? InterviewerEventType::AudioUnavailable
                            : InterviewerEventType::Error;
    snprintf(event.text, sizeof(event.text), "%s", message);
  }
  return result;
}
