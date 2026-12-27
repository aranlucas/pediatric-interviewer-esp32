# GPT-Live over WebRTC

This adapter connects an [OpenAI Live ESP32 SDK](https://github.com/openai/openai-live-esp32)
app to the interviewer Worker for scored or ungraded oral-board practice. The Worker
authenticates the device and asks ZeroRouter to exchange the SDP offer for
`gpt-live-latest`. Only the Worker needs `ZEROROUTER_API_KEY`. Audio and the
control channel go directly between the board and OpenAI. For scored calls, the board also sends
transcript turns over authenticated HTTPS to the same grading and review
service the Arduino interviewer uses.

## Configure an SDK app

1. Deploy the [Worker](../../worker/README.md) with device and gateway secrets.
   Use its HTTPS origin below. The existing Arduino WebSocket URL includes
   an agent path that does not belong in the signaling URL.
2. In an OpenAI SDK checkout at `4d7aacd963479d09f14b685946e8e4d0c42b8fa2`,
   run `git apply /absolute/path/to/firmware/openai-live/zerorouter.patch`.
   ZeroRouter returns only `type` and `sdp`. The patch lets the SDK learn the
   session ID from the authenticated `session.started` event and enforce it
   on subsequent events. It also passes caption deltas and a teardown signal
   to the app. Apply the full patch to a clean checkout, including when
   upgrading from the earlier signaling-only patch.
3. Follow the [SDK build guide](https://github.com/openai/openai-live-esp32/blob/main/docs/core.md)
   for your ESP-IDF board, including 24 kHz mono PCM16 capture and playback.
   Add this directory to your app's include paths and require `live_esp32`,
   `esp_http_client`, `mbedtls` and ArduinoJson 7.4.3 (the same header-only
   library as the Arduino sketch). Enable the ESP certificate bundle.
4. In the C++ app, configure the existing audio-enabled SDK config before
   `live_esp32_init`. Supply the device token from persistent provisioning.
   The context and strings must remain valid for the controller's lifetime.

```cpp
#include "worker_signaling.h"

static WorkerSignaling signaling{
    "https://your-worker.example/v1/live/sessions", provisionedDeviceToken,
    "behavior_guidance"};

config.context = &signaling;
config.api_key = nullptr;
config.exchange_sdp = WorkerSignaling::exchange;
config.transcript_delta = WorkerSignaling::transcript;
config.instant_connect = false;
config.greeting = nullptr;
ESP_ERROR_CHECK(signaling.startUploader(onProgress));
```

Implement `void onProgress(esp_err_t status, const JsonDocument &result)` in
the board app. The upload task owns the JSON until the callback returns.
Copy fields into the UI queue. On success, show `answerCount` out of
`questionCount`. When `type` is `interview_report`, display `outcome`,
`scoreSummary` and `reportId`. The uploader stops the call on completion.
On error, show that the review is pending. The task retries the same queued
turn with backoff. If the phase is `evaluation_failed`, show a retry button
that calls `signaling.retryReview()`. This avoids repeatedly paying for a
failed evaluation. Wait for pending turns to drain before starting another
call. For ungraded practice omit the topic, transcript callback and uploader.

If audio callbacks already use the context, pass the signaling object through
a board-specific wrapper for both callbacks. Only the SDK controller writes
captions. The upload task handles HTTPS separately. The board keeps up to
eight queued turns in RAM. A reboot loses unsent turns. Worker restarts
preserve acknowledged exchanges. Stopping the SDK flushes the current answer
for an early review. No answer means no review.

GPT-Live sends caption fragments without a turn classification tool. The board
groups them by speaker. The next candidate utterance closes the examiner
reply. The spoken cue “Interview complete” or SDK teardown flushes the last
turn. The Worker asks for “Follow-up” and “Case information” at the start of
those replies. If the model omits a cue or speakers overlap, an exchange can
be misclassified. Use synthetic cases only.

## Verify the SDK patch

From the patched SDK checkout with ESP-IDF sourced, run the host protocol suite.

```sh
cmake -S . -B build-host
cmake --build build-host --target live_tests
ctest --test-dir build-host -R '^live_protocol$' --output-on-failure
```

The ZeroRouter test checks answer capacity, exact SDP preservation, delayed
session identification and rejection of mismatched IDs. The Worker edge tests
exercise device authentication, rate limiting, offer bounds and response filtering.
