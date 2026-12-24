# Wokwi simulator

Runs the production sketch on Wokwi's ESP32-S3 model without credentials.

1. Complete the [firmware toolchain setup](../../README.md#build-the-device).
2. From the repository root, run `make compile-simulator`.
3. Open `simulator/wokwi/` as a VS Code workspace with the official Wokwi
   Simulator extension, then run **Wokwi: Start Simulator**.

`make simulate` runs the standard scenario with Wokwi CLI and `WOKWI_CLI_TOKEN`.
Builds stage copies under `build/`; edit source in `firmware/` or
`simulator/wokwi/fixtures/`, not the staged copy.

To tap, open the display's controls, set **Touch X** and **Touch Y**, then toggle
**Touch pressed** on and off; clicking pixels does not supply coordinates. In
Wokwi Terminal, `p` plays a speaker test, `b` checks the PCM ring, `t` tests the
topic guard and `e` tests event delivery.

## Live integration

This contacts the configured Worker and Gemini and creates a private R2 report.
Configure `interviewer_config.h` as described in the root guide, run
`make compile-simulator-integration`, start the VS Code simulator, and type `s`
in Wokwi Terminal. Success ends with `SIM_INTEGRATION: END_TO_END_PASSED`.
Type `i` before `s` to answer yourself: at each `SIM_MIC: awaiting answer`, enter
`a ` followed by your response.

The CLI live targets have a recorded gateway/TLS failure to the Worker
(`Could not connect to Cloudflare voice`); use the VS Code extension's IoT
Gateway instead and preserve TLS certificate validation. Recompile the standard
profile afterwards to return to credential-free simulation.

## Hardware acceptance limits

Wokwi does not model this exact Waveshare board. The display and touch
controllers, reset path, codec, I2S, microphone, power and real Wi-Fi/RF
stability still require physical-device validation.
