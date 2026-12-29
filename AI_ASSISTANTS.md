# Use AI assistants with Arduino Maker Workshop

Connect Codex, Claude Code, or GitHub Copilot to Arduino Maker Workshop through
the Model Context Protocol (MCP). For tasks you can try with your sketch, see
[copyable AI prompts](AI_PROMPTS.md).

## Enable, use, and disable

1. Open a trusted sketch in a local VS Code window or a [WSL window](#using-wsl)
   and complete Arduino CLI setup. The first workspace folder must contain
   a matching `sketchName.ino` or `sketchName.pde`.
   Use **Add as Active Workspace Folder** if needed.
2. Open **AI integration** (the robot icon), turn on **Enable AI integration**,
   and wait for **Ready in VS Code**. The integration is disabled by default.
3. Set up your client using the instructions below. Select **Copy test prompt**,
   paste it into the client, and check that it reports your sketch path and
   current board or build profile.

Select a board or build profile in Arduino Home before requesting board details,
board examples, or compilation. Run your AI client on the same computer as
VS Code. Remote SSH and Dev Containers are unsupported.

Each client entry works across trusted sketch windows in the same environment
and VS Code profile. The extension remembers enablement across restarts.
If several sketches are available, identify yours by path. Turn off **Enable AI
integration** to disconnect all sketches in that profile and stop automatic
reconnection.

## Client setup

| Client | Setup | Finish in your client |
| --- | --- | --- |
| Codex desktop, IDE, or CLI | **Set up Codex** | In desktop, open **Settings > MCP servers** and restart Arduino Maker Workshop. If it is absent, reopen Codex. In the IDE or CLI, restart the client. |
| Claude Code | **Set up Claude Code** | Start a new local session and confirm the server with `/mcp`. |
| GitHub Copilot | **Use with Copilot** | Start Arduino Maker Workshop from VS Code's MCP server list if needed, then enable its tools in the Copilot tool picker. |

For manual configuration, open **Manual setup instructions** on the AI
integration page. It generates the matching configuration with your actual
paths, including the Codex timeout setting. Follow its instructions to merge
the entry into your existing settings. No separate Node.js install is needed.
Run setup again if you change computers, VS Code profiles, or the VS Code
installation path.

### Using WSL

Open your sketch in a VS Code WSL window and install Arduino Maker Workshop
in that distribution. Run your AI client in the **same WSL distribution**
under the **same Linux user**. Separate Windows clients, including the
Windows Codex desktop app, are unsupported for WSL sketches.

Run client setup from **AI integration** in the WSL window.

- **Codex** can run as the VS Code extension installed in WSL or as the Linux
  CLI. Setup updates `~/.codex/config.toml` in WSL by default.
- **Claude Code** uses `~/.claude.json` in WSL by default. Start a new session
  in the same distribution after setup.
- **Copilot** uses VS Code's MCP support. Select **Use with Copilot** in the
  WSL window and start the server there.

If you use `CODEX_HOME` or `CLAUDE_CONFIG_DIR`, make sure the extension and
client use the same Linux configuration directory. Keep Windows configuration
files separate. After restarting the client, try the
[connection check](AI_PROMPTS.md#check-my-assistant-connection) and confirm
the reported Linux path matches the sketch open in WSL.

For uploads and serial tools, use a port that Arduino CLI can detect and
access inside WSL. Enabling AI integration does not forward USB devices.

## Available tools

Once your client is connected and the tools are enabled, describe what you want
to do in your own words. For example, say "Compile my current Arduino sketch."
If several sketches are open, identify yours by path. Your AI client decides
which tools to use for the request.

| Tool | What it does |
| --- | --- |
| `list_connected_sketches` | Lists sketches available in VS Code. |
| `get_project_context` | Shows the YAML default, active Arduino Home profile, and profile used for this request, along with board, dependency, build, and configuration details. |
| `list_dependencies` | Compares installed platforms and libraries with profile requirements. |
| `list_boards` | Lists available boards. |
| `list_ports` | Lists detected ports. |
| `get_board_details` | Shows board options, defaults, and current values for the selected board or requested profile. |
| `search_platforms` | Finds indexed board platforms and available versions. |
| `install_platform` | Installs an exact indexed platform version in the shared Arduino CLI package location. |
| `search_libraries` | Finds indexed libraries and available versions. |
| `install_library` | Installs an exact indexed library version and its dependencies in the shared Arduino CLI user libraries. |
| `list_examples` | Lists paths to board and installed-library examples, optionally filtered by library name. |
| `create_build_profile` | Compiles a target and saves its board options and pinned dependencies as a new profile. |
| `duplicate_build_profile` | Copies an existing profile's declared settings without compiling. |
| `select_build_profile` | Makes an existing profile active in Arduino Home. |
| `preview_build_profile_changes` | Checks proposed settings for one existing profile and returns a field-by-field preview. |
| `update_build_profile` | Rechecks and saves the exact preview in `sketch.yaml`, preserving unrelated settings and comments. |
| `compile_sketch` | Builds a sketch, with an optional clean build, and reports diagnostics, memory usage, and dependencies when available. Lists new or changed artifacts for a current build. |
| `get_compile_log` | Reads errors, warnings, diagnostics for a file, the last lines, or a compiler command from the latest assistant build without rebuilding. |
| `upload_sketch` | Uploads a current AI build over a detected local serial port. |
| `decode_esp32_backtrace` | Uses the matching ESP32 build to resolve crash addresses to functions and source locations. |
| `analyze_firmware` | Inspects the current ESP32 ELF for memory use, symbols, library estimates, local path indicators and size changes. |
| `capture_serial_output` | Collects serial text for a fixed duration or until a message appears. |
| `reset_and_capture_serial` | Resets a supported ESP32 once and captures startup output with the same two capture modes. |
| `list_firmware_tests` | Listens for a compatible device to announce its firmware, build and available tests. |
| `run_firmware_test` | Runs one advertised test with optional parameters and returns its result and metrics. Requires separate permission. |
| `run_firmware_test_suite` | Runs up to 16 advertised tests in order on one connection. Returns individual results, totals and available comparisons. Requires separate permission. |
| `start_serial_monitor` | Starts the visible VS Code Serial Monitor on a specified port. |
| `stop_serial_monitor` | Stops the visible monitor for that port, even if the board has been unplugged. |

Standalone reset, erase, bootloader flashing, arbitrary serial writes, and
continuous streaming to the assistant are unsupported.

### Boards, libraries, and examples

Install the board platform in the shared Arduino CLI package location before
requesting board details or board examples. Library search and library-only
example lists work without a selected board. Narrow long searches or ask for
examples from an exact library. Arduino CLI may fetch indexes and built-in
tools when it starts.

### Board-platform search and installation

Add any required board index in **Boards Manager** under **Additional Boards
URLs**. Search by platform name or ID, then request the exact ID and version
shown in the results.

Library installation also requires an exact indexed name and version. Both
installers use shared locations, so changing a version can affect other
sketches. If a build profile applies, it must declare the dependency and the
requested version must match any pin. Profile builds can fetch their own
dependencies into a separate cache. Git repositories, ZIP files, direct URLs,
and local paths are unsupported as installation sources.

Installation progress and cancellation are available in VS Code. A failed or
canceled installation can leave package changes.

### Profiles and dependencies

Enable build profiles in Arduino Home, save the sketch and configuration, and
wait for other Arduino operations to finish before changing profiles. Creating
and duplicating add a new name to `sketch.yaml`. Selecting a profile updates
Arduino Home and the status bar. Use an explicit profile in a request to apply
it to that request only.

`get_project_context` reports each profile by name when available.

- `defaultProfile` is the `default_profile` declared in `sketch.yaml`.
- `activeProfile` is the saved Arduino Home selection. If Home follows the
  default, this shows the profile name the default points to. If Home has
  no valid saved selection, this field is omitted.
- `resolvedProfile` identifies the profile used for this request's board,
  dependencies and build arguments. An explicit name takes precedence.
  With no explicit name or saved selection, MCP uses the YAML default if
  available. If the requested profile is missing, check the reported issues.

The entries in `availableProfiles` have matching `isDefault`, `isActive`
and `isResolved` flags. A single profile can have all three flags set.

- **Create** from the current target or an existing profile. Creation pins
  versions from a successful compilation and can fetch dependencies. It
  requires complete version information for indexed dependencies and rejects
  local dependencies, custom build properties, path remapping, and debug optimization. It
  omits the upload port and programmer settings.
- **Duplicate** to copy an existing profile, including any declared port,
  programmer, or custom build properties. Compile the copy to verify it builds.
- **Select** an existing named profile to use it by default in later requests.
  Creating or duplicating leaves the current selection in place. Selecting
  changes the local selection only. The YAML `default_profile` is preserved.

Choose an unused name of up to 64 letters, numbers, dots, underscores, or
hyphens, starting with a letter or number. `default_profile` is reserved.
On Windows, avoid trailing dots and names that differ only by case.

Dependency checks use standard Arduino CLI installations. They report declared
requirements, so a dependency listed as missing may still be available to a
build through its separate profile cache.

### Edit an existing profile

Save the sketch and enable build profiles. Ask for a preview with the exact
profile name. Review the changed fields, effective option labels and warnings
before asking the assistant to apply the preview. For example, a partition
layout may disable over-the-air updates or change the space available for data.

| Preview field | Behavior |
| --- | --- |
| `boardOptions` | Set option IDs to exact value IDs. A null value restores the board default. The board model stays the same. |
| `defines` | Add or change simple C and C++ macros with numeric or identifier values written as strings. Null removes a macro. Existing unrelated flags stay in place. |
| `buildProperties` | Replace `compiler.c.extra_flags`, `compiler.cpp.extra_flags` or `compiler.S.extra_flags` with supported space-separated compiler flags. Null removes the override. |
| `libraries` and `platforms` | Change up to eight existing indexed pins of each kind by exact library name or platform ID and version. Local library paths and package index URLs are preserved. |
| `makeDefault` | True sets the YAML default. False clears it only if this profile is the default. A Home selection that follows the default will follow this change. Explicit Home selections stay in place. |
| `removeLocalPaths` | Turn compiler path remapping on or off for this profile. |

Use `defines` to preserve other flags. Direct property edits replace the whole
value and accept simple `-D`, `-U`, optimization, debug, warning and language
standard flags. For example, `-Wall -O2` is supported. Edit C or C++ flags
separately from `defines`. Use Profiles Manager for more complex flag syntax.

Board option and flag edits require the matching board package in the
standard Arduino CLI installation, including the exact version if pinned.
A profile's isolated installation can differ. Version-only changes are
checked against configured indexes. CLI queries may refresh indexes.
Neither tool installs packages, compiles or uploads. Compile after saving to
verify the selected versions and compiler settings together.

The assistant applies changes with the same sketch, profile and `previewId`.
A preview with no changes needs no save. The latest 16 pending previews are
kept in memory in the connected window. Saving invalidates other previews
of the same sketch. Switching sessions or changing the files, configuration
or verified settings can require a new preview. Unsupported YAML layouts,
including aliases, anchors and multiline values being edited, are rejected
to protect unrelated content.

### Remove local paths from firmware

In **Profiles Manager**, open the profile's **Build Properties** and check
**Remove local paths from firmware**. You can also ask an assistant to preview
and save this change. Only `remove_local_paths: true` is stored in the profile.
The option is off by default.

Both manual and assistant compiles resolve the selected platform and generate
GCC `-ffile-prefix-map` flags for the sketch, build directory, libraries and
toolchain at build time. Existing compiler flags are preserved. This requires
a compatible GCC toolchain and recipes using the compiler extra flags.
An unsupported platform can fail the build. Turn the option off for that
profile if you need the original paths for debugging.

Path remapping can change `__FILE__` and debugger source references. Literal
strings and precompiled libraries can still contain absolute paths. Build
logs and local build artifacts can also contain them. Before sharing an ESP32
build, use [firmware analysis](#analyze-esp32-firmware) to check the loadable
sections and debug metadata separately.

### Compilation

Save your sketch and set the build output inside its folder. Enable **Verbose
Compile** to see which libraries and board platforms the build used. For
projects that rely on a pre-compile script, use the extension's **Compile**
command.

Changes to source files or build settings during setup can stop the request
before Arduino CLI starts. Changes during compilation can make the build stale
even if Arduino CLI finishes successfully. The result reports the reason when
available and asks you to compile again. Firmware artifact paths require a
current build. Saved upload-port and Serial Monitor preferences in
`.vscode/arduino.json` are outside the compile freshness check.

Compile and upload progress appears in Arduino CLI Output and can be canceled
in VS Code. Request interrupted operations again when ready. They are never
retried automatically.

### Read the compiler log

The assistant receives a preview of up to 2 KiB each from standard output and
standard error. The extension parses the live output for memory usage,
dependencies, and up to 100 diagnostics. A shortened preview (`truncated`)
does not reduce the quality of those reports. An empty diagnostics list on a
successful build means the parser recognized no messages. The compiler can
suppress warnings, and some output formats and languages are unsupported.

After a successful or failed `compile_sketch`, the assistant can pass the same
`sketchPath` and returned `operationId` to `get_compile_log`. Each request reads
the redacted log in that VS Code window. It never runs a command or opens a
source file. A new assistant compilation replaces the log when the compiler
starts. Disconnecting the sketch from the bridge or reloading VS Code clears
it. Manual builds and profile creation do not populate this log.

| Filter | What the assistant receives |
| --- | --- |
| `errors` or `warnings` | Only recognized lines of that severity. Optionally supply `file`. |
| `diagnostics` | Recognized errors, warnings, and notes, optionally filtered by `file`. |
| `tail` | The last `limit` lines in order, including messages in unrecognized formats. |
| `invocation` | Logged GCC or Clang compile commands for the required `file`. Enable **Verbose Compile** before building. A cached file may need a clean build. |

Use a literal filename or path for `file`. Include trailing folder names to
distinguish files with the same name. A sketch's `.ino` name also matches its
generated `.ino.cpp` file. Commands show the arguments as logged. Contents of
`@response` files are not expanded.

Set `limit` from 1 to 100 lines (default 100). Each page holds up to 32 KiB.
If a response includes `nextOffset`, repeat the same request with that value
as `offset` and concatenate the returned `output` strings, including for a
single long command. The window keeps up to 64 MiB in memory. Older lines
can fall outside that limit, and individual lines over 1 MiB are omitted.
Check `compileLog.complete` and `compileLog.notes` for any lost output.

### Firmware upload

Compile through your assistant before uploading, including after creating a
profile. Upload requires a successful matching AI build with a sketch-named
`.bin`, `.hex`, or `.uf2` directly in its output folder. Keep the sources, board
settings, profile, and build files unchanged between the two requests. Recompile
after changing external libraries, board packages, or custom build assets.

Specify the exact detected local port, such as `COM5` or `/dev/ttyUSB0`. This
port takes precedence for the request, including when a profile declares a
different one. Check that the board on that port matches the build. Use the
normal extension workflow for OTA or network uploads, programmers, or
authentication fields.

Upload stops VS Code's Serial Monitor on that port and leaves it stopped. A
failed or canceled upload may leave the board partially programmed. If Arduino
CLI completes the upload but build verification fails afterward, the board may
already have been programmed.

### ESP32 crash decoding

Keep the unchanged ELF and sources from the successful AI build that produced
the running firmware. Paste the crash log with its backtrace or exception
address, up to 8 KiB. The decoder uses the installed ESP32 toolchain and
reports unresolved frames. Rebuilding after a crash can produce a different ELF.

### Analyze ESP32 firmware

Compile through the assistant and keep the sketch, profile, toolchain and build
output unchanged. Analysis checks the recorded ELF for the chosen target
(32-bit ESP32 Xtensa or RISC-V). It does not open the board or run a build.
Use `limit` to request 1 to 100 entries per ranking, default 20.

- Inspect the largest functions, writable static variables and allocated sections.
  The flash estimate counts file-backed sections including initialized RAM.
  IRAM and DRAM estimates use section names. Image padding, stack and live heap
  can make these figures differ from the upload image or runtime readings.
- A fresh matching GNU linker map enables estimates by archive or library.
  Some bytes remain unattributed. Try a clean assistant compile if the map is
  missing or stale.
- Supply up to 64 exact ELF names in `symbols`, including mangled C++ names
  where applicable. A missing name can result from inlining or optimization.
  A stripped symbol table produces unknown results.
- Local path indicators distinguish loadable content from debug data and
  metadata. Detection is approximate and does not return the matching strings.

Analyze once before making changes, then compile and analyze again in the same
window. The second report compares sizes against the previous distinct ELF for
that sketch, board and profile. Repeating a query preserves the comparison.

### Serial capture

Use the detected port and the firmware's baud rate (300 to 2,000,000).
Opening the port can reset some boards. Both capture tools use 8-N-1.

- For a fixed capture, set `durationMs` from 1000 to 60000 and `maxOutputBytes`
  from 1024 to 65536. Capture stops at either limit.
- To wait for an event, supply `until` and `timeoutMs` from 1000 to 600000.
  Omit `durationMs`. The most recent complete lines are kept while waiting.
  The output limit defaults to 8192 bytes and accepts the same range as above.

`until` accepts one literal string or a list of up to eight distinct strings of
1 to 256 characters. Matching is case-sensitive on complete, redacted UTF-8
lines. End each line with a newline. Lines over 64 KiB are skipped. The earliest
match on the first matching line wins, with ties resolved in list order.
`stopReason` is `matched` with `matchedEvent` on a match, or `timeout` if the
wait expires. A timeout can return useful output. It gives no confirmation
that an event occurred. A client with a shorter request timeout can interrupt
a long observation.

**AI Serial Capture** shows a live preview in VS Code. The assistant receives
the transcript when capture ends. Press **Stop capture** to finish early and
return the text collected so far. Canceling or disconnecting can prevent that
text from reaching the assistant.

Use **Copy** or **Save** after capture finishes. The latest transcript is kept
until the next capture or a VS Code reload. Closing the panel leaves capture
running. Reopen it with **Arduino Maker Workshop: Show AI Serial Capture**.

Wait for other Arduino operations to finish before capturing. Capture stops
VS Code's Serial Monitor on the same port and leaves it stopped. Close other
applications if they are holding the port.

### Run developer firmware tests

This feature requires firmware that implements the protocol below. The
[ESP32 example](examples/FirmwareTests/FirmwareTests.ino) uses ArduinoJson 7
and 115200 baud. It offers a timed addition check (`benchmark`, optional
`iterations` from 1 to 50000) and a free-heap reading (`memory`). Load the
example only on a development board where replacing the firmware is intended.

1. Use an explicit detected local port and the firmware baud rate. Ask for
   available tests. Discovery listens without sending a test command.
2. To allow requests, open **AI integration > Open firmware test settings** and
   enable `arduinoMakerWorkshop.ai.allowFirmwareTests` in **User** settings.
   It defaults to off. This choice applies across trusted sketch windows in
   the current VS Code profile on this machine. Workspace settings cannot
   grant permission. Turn it off after testing.
3. Choose tests you understand. They can operate physical hardware without a
   further extension prompt. Specify the exact announced `firmware`, `build`
   and test `name`, or an ordered `tests` array of objects with `name` and
   optional `params`. The bridge checks the announcement again and verifies
   every requested name before sending the first command. The device reports
   its own identity. This check cannot authenticate a device or establish
   that it is running a particular local ELF.

Opening a port can reset the board. These tools stop VS Code Serial Monitor
on that port and leave it stopped. The Arduino CLI output channel shows
redacted test traffic. Keep secrets out of test inputs and replies.
`timeoutMs` covers monitor startup, the announcement and all requested tests.
It defaults to 30000 and accepts 1000 to 600000. Port preparation can take up
to 30 additional seconds. The bridge never retries a command. If interrupted,
check device state before running again. An in-flight command may have run.

Suites collect pass, fail and skip counts. A reported test failure allows the
remaining tests to run. A protocol or connection failure stops the suite.
Compare complete runs on distinct build IDs using the same sketch, board,
profile, port, baud rate, firmware ID, test order and parameters. A comparison
shows outcome changes and numeric metric differences (current minus previous).
Interpret units and acceptable thresholds using your firmware's definitions.
Both analysis and test histories are kept in memory for up to 16 combinations
each in the current window. Disconnecting the integration clears them.

#### Firmware protocol

Use one UTF-8 JSON object per line ending in LF. Keep each incoming device
line within 8192 bytes. Announce periodically while idle so discovery still
works if the port opens after boot. Change the build ID for each firmware
revision and use an optional `boot` ID that changes on each restart.

```json
{"amw":1,"type":"ready","firmware":"workshop-demo","build":"dev-42","boot":"a12f","tests":["benchmark","memory"]}
```

The bridge sends one request at a time. Only accept known tests, validate
all parameters on the device and keep the interface out of production builds.

```json
{"amw":1,"id":"f408bb54-8b64-47cd-a7ce-28f128940c49","command":"test","name":"benchmark","params":{"iterations":10000}}
```

Echo the request ID in the reply. Use `passed`, `failed` or `skipped`. The
following numbers illustrate the format.

```json
{"amw":1,"id":"f408bb54-8b64-47cd-a7ce-28f128940c49","status":"passed","metrics":{"elapsed_us":85,"sum":50005000}}
```

IDs, names and keys use 1 to 64 ASCII letters, digits, dots, underscores or
hyphens and begin with a letter or digit. Advertise up to 64 distinct tests.
Parameter and metric values can be strings, finite numbers or booleans.
Use up to 16 parameters (128 characters per string, 1024 bytes total as JSON),
32 metrics (256 characters per string) and an optional 512-character
`message`. Ordinary firmware logs and unrelated replies are ignored. A changed
announcement during a suite stops the session.

### Watch live output in VS Code

Keep the Serial Monitor extension enabled and provide the detected port and
firmware baud rate. The monitor keeps running after the assistant's
request ends. Stop it in VS Code or ask the assistant to stop that port.

The assistant receives monitor status only. Use [serial capture](#serial-capture)
when you want it to analyze the text. If a monitor request reports that it is
still pending, wait for it to settle before requesting another port operation.

### Restart firmware and inspect startup

Select an ESP32 board or profile and use its native USB Serial/JTAG port (VID
`303A`, PID `1001`). USB-to-serial adapters are unsupported. Provide the same
port, baud rate, and limits as for ordinary capture.

The tool opens the capture before sending a single reset signal. The capture
window includes time spent reconnecting to the original port. Early messages
can be missed. Use the captured output to check whether startup succeeded.
After capture succeeds, you can ask the assistant to start the visible monitor.

## Troubleshooting

- **No sketches appear.** Check that the intended sketch is open and
  trusted, Arduino CLI is ready, and the AI integration page says **Ready in VS
  Code**. If the same sketch appears more than once, close its extra windows.
- **The server is missing or stale.** Restart it or reopen the client. If you
  see duplicate entries, keep the `arduino_maker_workshop` entry created by
  setup. Run client setup again after moving or reinstalling VS Code. In WSL,
  repeat setup in the WSL window if a VS Code Server update changes the path
  to its Node.js executable.
- **Sketch connection authentication fails.** Run **Developer: Reload Window**
  in the sketch window, wait for **Ready in VS Code**, and retry the test
  prompt.
- **Compilation cannot start.** Save the sketch, check the selected board or
  profile and build output path, and wait for any Arduino operation to finish.
- **Upload rejects the build or port.** Check the [upload
  requirements](#firmware-upload), refresh the port list, and close other
  applications using the requested port.

## Privacy

Your assistant receives requested project information and command output.
Credential filtering is best effort. Keep secrets out of build flags and logs,
and keep generated client configuration and AI integration storage out of
shared project files.
