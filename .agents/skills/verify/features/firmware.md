# Firmware without a board

The board runs the same interview over the same messages. These checks cover the message parser, the simulator settings and the images. They do not show a screen or play a sound.

## Sub-features

- Parsing of the messages the interviewer Worker sends
- Wokwi simulator settings
- The board image and the two simulator images

## How to get to it (user POV)

The board's screen and speaker show the result. Without a board, only the build and the parser can be checked.

## Driving it with make

Preconditions: a C++17 compiler, `jq` and Ruby. No server is needed.

Run the parser tests against the pinned ArduinoJson. `make setup` installs it for your whole account, so use a copy in `$RUN` instead. It must exit 0:

```sh
JSON=$(sed -n 's/^ *- ArduinoJson (\(.*\))$/\1/p' firmware/angry_cat_pediatric_interviewer/sketch.yaml)
curl -sfL https://github.com/bblanchon/ArduinoJson/archive/refs/tags/v$JSON.tar.gz | tar xz -C $RUN
make test-host ARDUINOJSON_INCLUDE=$RUN/ArduinoJson-$JSON/src > $EVIDENCE/test-host.log 2>&1; echo "test-host $?"
```

Check the simulator settings. It must exit 0:

```sh
make simulator-config-check > $EVIDENCE/simulator.log 2>&1; echo "simulator-config $?"
```

Build the images, for a change to firmware or simulator code. This needs `arduino-cli`. `make setup` installs a board core and libraries for your whole account, so give it a private folder. It downloads several GB; set `VERIFY_ARDUINO` to a folder outside the repository to keep them for the next run:

```sh
A=${VERIFY_ARDUINO:-$RUN/arduino}
export ARDUINO_DIRECTORIES_DATA=$A/data ARDUINO_DIRECTORIES_DOWNLOADS=$A/staging ARDUINO_DIRECTORIES_USER=$A/user
export ARDUINO_BOARD_MANAGER_ADDITIONAL_URLS=https://espressif.github.io/arduino-esp32/package_esp32_index.json
make setup > $EVIDENCE/setup.log 2>&1; echo "setup $?"
for image in compile compile-simulator compile-simulator-integration; do
  make $image > $EVIDENCE/$image.log 2>&1; echo "$image $?"; grep 'Sketch uses' $EVIDENCE/$image.log
done
```

Each must exit 0 and report its size, below 100%.

Not verified: `make format-check` needs `clang-format`, which was not installed when this was written. CI runs it. `make simulate` needs `wokwi-cli` and a `WOKWI_CLI_TOKEN`.

## Gotchas

- `make upload` writes to a connected board. Only when asked.
- Do not run `make test-host` without `ARDUINOJSON_INCLUDE` unless `make setup` ran: it looks in your own Arduino folder.
- A simulator image that builds says nothing about the screen, touch, audio or Wi-Fi of the real board.
