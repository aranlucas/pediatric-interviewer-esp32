# Firmware without a board

The board runs the same interview over the same messages. These checks cover the message parser, the simulator settings and the images. They do not show a screen or play a sound.

## Sub-features

- Parsing of the messages the interviewer Worker sends
- Wokwi simulator settings
- The board image and the two simulator images

## How to get to it (user POV)

The board's screen and speaker show the result. Without a board, only the build and the parser can be checked.

## Driving it with make

Preconditions: a C++17 compiler, `jq` and Ruby, the first block of Launch in [SKILL.md](../SKILL.md#launch), and `passed` from the [baseline](README.md#baseline-preconditions). No server is needed.

Make a copy with the pinned libraries and check it. The copy has no `interviewer_config.h`, so no real Wi-Fi password or token gets into an image. Expect `doctor 0`:

```sh
FW=${RUN:?}/firmware
git clone -q --no-checkout "$REPO" "$FW" && git -C "$REPO" ls-files -s | grep ^160000 | git -C "$FW" update-index --index-info && copy "$FW"
git -C "$FW" submodule update --init --recursive --depth 1 > "$EVIDENCE/libraries.log" 2>&1
firmware_checks() {
  c++ --version > /dev/null && echo "C++ compiler works" && jq --version && ruby --version && [ -n "$SUMS" ] && [ "$SUMS" = "$(sums)" ] && echo "copy is current" &&
    [ "$(git -C "$FW" submodule status | grep -c '^ ')" = "$(git -C "$REPO" ls-files -s | grep -c ^160000)" ] && echo "libraries are the pinned ones"
}
fw() { passed firmware && (cd "$FW" && iso "$@"); }
doctor firmware; echo "doctor $?"
```

`doctor firmware` replaces the web check: run `doctor` again before you go back to the web steps.

Run the parser tests against the pinned ArduinoJson. It must exit 0:

```sh
JSON=$(sed -n 's/^ *- ArduinoJson (\(.*\))$/\1/p' firmware/angry_cat_pediatric_interviewer/sketch.yaml)
passed firmware && curl -sfL https://github.com/bblanchon/ArduinoJson/archive/refs/tags/v$JSON.tar.gz | tar xz -C "$RUN"
fw make test-host ARDUINOJSON_INCLUDE=$RUN/ArduinoJson-$JSON/src > "$EVIDENCE/test-host.log" 2>&1; echo "test-host $?"
```

Check the simulator settings. It must exit 0:

```sh
fw make simulator-config-check > "$EVIDENCE/simulator.log" 2>&1; echo "simulator-config $?"
```

Build the images, for a change to firmware or simulator code. This needs `arduino-cli`. The board core and libraries go to a private folder, never to your own Arduino folder. They are several GB; set `VERIFY_ARDUINO` to a folder outside the repository to keep them for the next run:

```sh
A=${VERIFY_ARDUINO:-${RUN:?}/arduino}; mkdir -p "$A" && A=$(cd "$A" && pwd -P)
export ARDUINO_DIRECTORIES_DATA=$A/data ARDUINO_DIRECTORIES_DOWNLOADS=$A/staging ARDUINO_DIRECTORIES_USER=$A/user
export ARDUINO_BOARD_MANAGER_ADDITIONAL_URLS=https://espressif.github.io/arduino-esp32/package_esp32_index.json
fw make setup > "$EVIDENCE/setup.log" 2>&1; echo "setup $?"
for image in compile compile-simulator compile-simulator-integration; do
  fw make $image > "$EVIDENCE/$image.log" 2>&1; echo "$image $?"; grep 'Sketch uses' "$EVIDENCE/$image.log"
done
```

Each must exit 0 and report its size, below 100%.

Not verified: `make format-check` needs `clang-format`, which was not installed when this was written. CI runs it. `make simulate` needs `wokwi-cli` and a `WOKWI_CLI_TOKEN`.

## Gotchas

- `make upload` writes to a connected board. Only when asked.
- The images need real paths. If `$RUN` or `$A` goes through a symlink, as `/var` does on macOS, all three builds fail with missing libraries.
- A simulator image that builds says nothing about the screen, touch, audio or Wi-Fi of the real board.
