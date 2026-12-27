#pragma once

#include <ArduinoJson.h>
#include <deque>
#include <mutex>
#include <string>
#include <strings.h>

// One producer (the SDK controller), one consumer (the board's HTTP task).
// Preserve the examiner's entire reply across caption deltas. The next
// candidate utterance closes that reply without relying on a silence timer.
class ScoredTurns {
public:
  bool reset() {
    std::lock_guard<std::mutex> guard(lock_);
    if (!queue_.empty())
      return false;
    examiner_.clear();
    answer_.clear();
    ended_ = failed_ = false;
    sequence_ = 0;
    return true;
  }

  void append(bool candidate, const char *delta) {
    std::lock_guard<std::mutex> guard(lock_);
    if (ended_ || failed_)
      return;
    if (!delta) {
      if (!examiner_.empty() || !answer_.empty() || sequence_)
        enqueue(true);
      ended_ = true;
      return;
    }
    if (!*delta || ((candidate ? answer_ : examiner_).empty() &&
                    !delta[strspn(delta, " \t\r\n")]))
      return;
    if (candidate && !examiner_.empty())
      enqueue(false);
    if (candidate && !sequence_)
      return; // Wake-up speech before the first prompt.
    auto &text = candidate ? answer_ : examiner_;
    if (text.size() + strlen(delta) > 4000) {
      failed_ = true;
      return;
    }
    text += delta;
    const auto start = examiner_.find_first_not_of(" \t\r\n");
    if (!candidate && !answer_.empty() && start != std::string::npos &&
        strncasecmp(examiner_.c_str() + start, "Interview complete", 18) == 0) {
      enqueue(true);
      ended_ = true;
    }
  }

  // Keep the front item until its sequence is acknowledged. A lost HTTP
  // response must retry the same payload, including the final answer.
  std::string pending() {
    std::lock_guard<std::mutex> guard(lock_);
    return queue_.empty() ? "" : queue_.front();
  }

  bool acknowledge(unsigned sequence, bool complete = false) {
    std::lock_guard<std::mutex> guard(lock_);
    if (queue_.empty() || sequence != sequence_ - queue_.size() + 1)
      return false;
    if (complete) {
      // The Worker owns the count. Ignore extra speech while grading.
      ended_ = true;
      queue_.clear();
      return true;
    }
    queue_.pop_front();
    return true;
  }

  bool failed() {
    std::lock_guard<std::mutex> guard(lock_);
    return failed_;
  }

private:
  void enqueue(bool finish) {
    if (queue_.size() >= 8) {
      failed_ = true;
      return;
    }
    JsonDocument doc;
    doc["sequence"] = ++sequence_;
    doc["answer"] = answer_;
    doc["examiner"] = examiner_;
    doc["finish"] = finish;
    std::string json;
    serializeJson(doc, json);
    if (doc.overflowed() || json.size() > 16384) {
      failed_ = true;
      return;
    }
    queue_.push_back(std::move(json));
    examiner_.clear();
    answer_.clear();
  }

  std::mutex lock_;
  std::deque<std::string> queue_;
  std::string answer_, examiner_;
  unsigned sequence_ = 0;
  bool ended_ = false, failed_ = false;
};
