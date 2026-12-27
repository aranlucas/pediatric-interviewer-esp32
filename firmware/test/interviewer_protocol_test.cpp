#include "../openai-live/scored_turns.h"
#include "interviewer_protocol.h"
#include "playback_reserve.h"
#include <cassert>
#include <cstring>

static void reportIds() {
  assert(validReportId("12345678-abCD-4321-9876-abcdef012345"));
  assert(!validReportId(nullptr));
  assert(!validReportId("12345678-abcd-4321-9876-abcdef01234"));
  assert(!validReportId("12345678_abcd-4321-9876-abcdef012345"));
  assert(!validReportId("12345678-abcd-4321-9876-abcdef01234g"));
}

static void playbackReserve() {
  PlaybackReserve reserve;
  // 24 kHz mono PCM16: two full Worker frames can play immediately.
  assert(!reserve.ready(4800, false, 0));
  assert(!reserve.ready(9598, false, 90));
  assert(reserve.ready(9600, false, 100));

  // After starvation, a partial frame gets its own deadline. More bytes
  // must not extend it, even when the millisecond counter wraps.
  assert(!reserve.ready(960, false, UINT32_MAX - 99));
  assert(!reserve.ready(1920, false, 99));
  assert(reserve.ready(1920, false, 100));

  // An ordered end of speech releases even a short tail, never empty PCM.
  assert(!reserve.ready(0, true, 200));
  assert(!reserve.ready(480, false, 201));
  assert(reserve.ready(480, true, 202));
  assert(!reserve.ready(4800, false, 500));
}

static void speechFrames() {
  const int16_t threshold[] = {1100, -1100};
  const int16_t loud[] = {0, -1600};
  const int16_t quiet[] = {0, 1500};
  assert(!containsSpeech(nullptr, 0));
  assert(!containsSpeech(reinterpret_cast<const uint8_t *>(threshold),
                         sizeof threshold));
  assert(containsSpeech(reinterpret_cast<const uint8_t *>(loud), sizeof loud));
  assert(
      !containsSpeech(reinterpret_cast<const uint8_t *>(quiet), sizeof quiet));
}

static ServerMessage parse(const char *json, DeviceInterviewReport &report) {
  return parseServerMessage(reinterpret_cast<const uint8_t *>(json),
                            strlen(json), report);
}

static void serverMessages() {
  DeviceInterviewReport report;
  assert(parse("{", report).kind == MessageKind::Ignore);
  assert(parse(R"({"type":"unknown"})", report).kind == MessageKind::Ignore);
  const auto state = parse(
      R"({"type":"interview_state","phase":"interviewing","questionNumber":2,"answerCount":1,"question":"What next?"})",
      report);
  assert(state.kind == MessageKind::Event &&
         state.event.type == InterviewerEventType::InterviewState);
  assert(state.event.answerCount == 1 && state.event.questionNumber == 2);
  assert(state.event.totalQuestions == 6 &&
         strcmp(state.event.text, "What next?") == 0);
  const auto audio = parse(
      R"({"type":"audio_config","format":"pcm16","sampleRate":24000})", report);
  assert(audio.kind == MessageKind::AudioConfig && audio.accepted);
  assert(
      !parse(R"({"type":"audio_config","format":"pcm16","sampleRate":16000})",
             report)
           .accepted);
  assert(parse(R"({"type":"error","message":"TTS unavailable"})", report)
             .event.type == InterviewerEventType::AudioUnavailable);
  assert(parse(R"({"type":"error","message":"Session failed"})", report)
             .event.type == InterviewerEventType::Error);
}

static void reviewMessages() {
  DeviceInterviewReport report;
  const auto invalid = parse(
      R"({"type":"interview_report","reportId":"12345678-abcd-4321-9876-abcdef012345","scoreSummary":[{"score":4}]})",
      report);
  assert(invalid.kind == MessageKind::Ignore && !report.ready);
  const char *review =
      R"({"type":"interview_report","reportId":"12345678-abcd-4321-9876-abcdef012345","outcome":"pass","scoreSummary":[{"skillset":"Communication","score":3}]})";
  const auto result = parse(review, report);
  assert(result.kind == MessageKind::Event &&
         result.event.type == InterviewerEventType::ReportReady);
  assert(report.ready && report.scoreCount == 1 && report.scores[0].score == 3);
  assert(strcmp(report.scores[0].skillset, "Communication") == 0);
  assert(parse(review, report).kind == MessageKind::Ignore);
}

static void scoredCaptions() {
  ScoredTurns turns;
  turns.append(true, "Hello");
  turns.append(false, "Question ");
  turns.append(false, "one?");
  turns.append(true, "My ");
  turns.append(true, "answer.");
  const auto first = turns.pending();
  JsonDocument doc;
  assert(!deserializeJson(doc, first));
  assert(doc["sequence"] == 1 && doc["answer"] == "" &&
         doc["examiner"] == "Question one?");
  assert(!turns.acknowledge(2) && turns.pending() == first);
  assert(turns.acknowledge(1));
  turns.append(false, "Interview ");
  turns.append(false, "complete.");
  assert(!deserializeJson(doc, turns.pending()));
  assert(doc["sequence"] == 2 && doc["answer"] == "My answer." &&
         doc["finish"] == true);
  turns.append(false, nullptr);
  assert(turns.acknowledge(2) && turns.pending().empty());

  ScoredTurns extra;
  extra.append(false, "Question six?");
  extra.append(true, "Last answer");
  extra.append(false, "Another question?");
  extra.append(true, "Extra speech");
  extra.append(false, nullptr);
  assert(extra.acknowledge(1));
  assert(extra.acknowledge(2, true));
  assert(extra.pending().empty());
  assert(extra.reset());

  ScoredTurns partial;
  partial.append(false, "How?");
  partial.append(true, "Before disconnect");
  partial.append(false, nullptr);
  assert(partial.acknowledge(1));
  assert(!deserializeJson(doc, partial.pending()));
  assert(doc["answer"] == "Before disconnect" && doc["finish"] == true);
}

int main() {
  scoredCaptions();
  reportIds();
  playbackReserve();
  speechFrames();
  serverMessages();
  reviewMessages();
}
