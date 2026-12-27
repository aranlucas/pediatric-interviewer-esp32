#pragma once

#include "scored_turns.h"
#include <esp_crt_bundle.h>
#include <esp_http_client.h>
#include <esp_random.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <live_esp32.h>
#include <string.h>

// The board context can extend this struct with its own audio state.
struct WorkerSignaling {
  const char *url;
  const char *deviceToken;
  const char *topic = nullptr;
  char interviewId[33] = {};
  ScoredTurns turns;

  // Start once, before starting the SDK, with a process-lifetime context.
  // The callback runs on the upload task and borrows the JSON until return.
  using Progress = void (*)(esp_err_t, const JsonDocument &);
  Progress progress = nullptr;
  TaskHandle_t uploader = nullptr;

  // Resume only on an explicit retry after the evaluator exhausted its own
  // retries. Reposting a failed evaluation may incur another provider charge.
  void retryReview() {
    if (uploader)
      xTaskNotifyGive(uploader);
  }

  esp_err_t startUploader(Progress callback) {
    if (!callback || progress || !topic)
      return ESP_ERR_INVALID_ARG;
    progress = callback;
    if (xTaskCreate(uploadTask, "live-scores", 8192, this, 2, &uploader) !=
        pdPASS) {
      progress = nullptr;
      return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
  }

  static void transcript(void *context, bool candidate, const char *delta) {
    static_cast<WorkerSignaling *>(context)->turns.append(candidate, delta);
  }

  // Call from one background task. Retry transient failures with backoff.
  // A completed report contains the same compact score summary as Arduino.
  esp_err_t uploadNext(JsonDocument &progress) {
    const auto body = turns.pending();
    if (body.empty())
      return turns.failed() ? ESP_ERR_INVALID_SIZE : ESP_ERR_NOT_FOUND;

    std::string endpoint(url);
    const auto slash = endpoint.rfind('/');
    if (slash == std::string::npos)
      return ESP_ERR_INVALID_ARG;
    endpoint.replace(slash + 1, std::string::npos, "turns");
    std::string reply(8192, '\0');
    size_t length = 0;
    int status = 0;
    const auto result = post(endpoint.c_str(), body.c_str(), reply.data(),
                             reply.size(), &length, &status);
    if (result != ESP_OK)
      return result;
    if (status != 200 || deserializeJson(progress, reply.c_str(), length))
      return ESP_FAIL;
    const char *phase = progress["phase"] | "";
    if (!strcmp(phase, "evaluating") || !strcmp(phase, "evaluation_failed"))
      return ESP_ERR_TIMEOUT;
    if (!turns.acknowledge(progress["sequence"] | 0u,
                           !strcmp(phase, "complete")))
      return ESP_ERR_INVALID_STATE;
    return ESP_OK;
  }

  static esp_err_t exchange(void *context, bool prepare, const char *offer,
                            char *answer, size_t capacity, size_t *length,
                            int *status) {
    if (prepare)
      return ESP_ERR_NOT_SUPPORTED;
    auto *board = static_cast<WorkerSignaling *>(context);
    if (!board || !board->url || strncmp(board->url, "https://", 8) ||
        !board->deviceToken || !*board->deviceToken ||
        strpbrk(board->deviceToken, "\r\n") || !offer || !answer || !length ||
        !status)
      return ESP_ERR_INVALID_ARG;

    if (board->topic) {
      if (strpbrk(board->topic, "\r\n") || !board->turns.reset())
        return ESP_ERR_INVALID_STATE;
      uint8_t bytes[16];
      esp_fill_random(bytes, sizeof(bytes));
      for (size_t i = 0; i < sizeof(bytes); ++i)
        snprintf(board->interviewId + 2 * i, 3, "%02x", bytes[i]);
    }
    return board->post(board->url, offer, answer, capacity, length, status);
  }

private:
  static void uploadTask(void *arg) {
    auto *board = static_cast<WorkerSignaling *>(arg);
    unsigned delayMs = 250;
    for (;;) {
      JsonDocument result;
      const auto err = board->uploadNext(result);
      if (err == ESP_OK) {
        if (result["phase"] == "complete")
          live_esp32_stop();
        board->progress(err, result);
        delayMs = 250;
      } else if (err != ESP_ERR_NOT_FOUND) {
        board->progress(err, result);
        if (result["phase"] == "evaluation_failed")
          ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        if (delayMs < 16000)
          delayMs *= 2;
      }
      vTaskDelay(pdMS_TO_TICKS(delayMs));
    }
  }

  esp_err_t post(const char *endpoint, const char *offer, char *answer,
                 size_t capacity, size_t *length, int *status) {
    *length = 0;
    *status = 0;
    struct Response {
      char *data;
      size_t capacity;
      size_t used;
      bool overflow;
    } response{answer, capacity, 0, false};

    esp_http_client_config_t http{};
    http.url = endpoint;
    http.method = HTTP_METHOD_POST;
    http.crt_bundle_attach = esp_crt_bundle_attach;
    http.disable_auto_redirect = true;
    http.timeout_ms = topic ? 65000 : 25000;
    http.user_data = &response;
    http.event_handler = [](esp_http_client_event_t *event) -> esp_err_t {
      if (event->event_id != HTTP_EVENT_ON_DATA || event->data_len <= 0)
        return ESP_OK;
      auto &out = *static_cast<Response *>(event->user_data);
      const auto size = static_cast<size_t>(event->data_len);
      if (size > out.capacity - out.used) {
        out.overflow = true;
        return ESP_ERR_INVALID_SIZE;
      }
      memcpy(out.data + out.used, event->data, size);
      out.used += size;
      return ESP_OK;
    };

    auto client = esp_http_client_init(&http);
    if (!client)
      return ESP_ERR_NO_MEM;
    esp_err_t result =
        esp_http_client_set_header(client, "X-Device-Token", deviceToken);
    if (result == ESP_OK && topic)
      result =
          esp_http_client_set_header(client, "X-Interview-Id", interviewId);
    if (result == ESP_OK && topic)
      result = esp_http_client_set_header(client, "X-Interview-Topic", topic);
    if (result == ESP_OK)
      result = esp_http_client_set_header(client, "Content-Type",
                                          "application/json");
    if (result == ESP_OK)
      result = esp_http_client_set_post_field(client, offer, strlen(offer));
    if (result == ESP_OK)
      result = esp_http_client_perform(client);
    *status = esp_http_client_get_status_code(client);
    esp_http_client_cleanup(client);
    if (response.overflow)
      return ESP_ERR_INVALID_SIZE;
    if (result == ESP_OK)
      *length = response.used;
    return result;
  }
};
