# Use AI assistants with Arduino Maker Workshop (preview)

Connect Codex, Claude Code, or Copilot to inspect your Arduino projects, discover
boards, libraries, and examples, check dependencies, and install indexed board
platforms and libraries. You can create build profiles from successful compilations,
duplicate existing profiles, and select the active build profile in Arduino Home.
An assistant can also compile sketches, upload firmware over a local serial
connection, capture serial output, open the live Serial Monitor in VS Code,
restart supported ESP32 boards to inspect startup, and decode ESP32 crash logs.
Compile and upload progress appears in VS Code's Arduino CLI Output panel and status bar,
with the usual cancel control.

For copyable prompts organized around project goals, see
[AI prompts for your Arduino projects](AI_PROMPTS.md).

This preview is disabled by default. Select **AI integration** (the robot icon)
in the extension's navigation bar and turn on **Enable AI integration**.
Home shows a short status summary and a link to the AI integration page. The choice
is saved for this computer and VS Code profile. Trusted local sketch windows
become available to your assistant automatically after reloads and restarts.

Choose a setup button once for each client you want to use:

| Client | Primary setup | Destination |
| --- | --- | --- |
| Codex desktop, IDE, or CLI | **Set up Codex** saves the server entry and compile timeout | `~/.codex/config.toml`, or `$CODEX_HOME/config.toml` when set |
| Claude Code | **Set up Claude Code** saves a user-level server entry | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when set |
| Copilot / VS Code | **Use with Copilot** explains selecting the automatically registered server | VS Code MCP tools picker; no configuration file is edited |

The buttons configure the runtime included with VS Code, its paths, and the required
environment setting for you. You do not need to install Node.js separately.
They do not require the Codex or Claude CLI to be installed and do not install an
AI client. Codex uses TOML; Claude Code uses JSON. Only the chosen client's
Arduino Maker Workshop entry is configured. Other servers, client settings, and tool approval preferences are
preserved. Existing files are backed up alongside the original with an
`.amw-backup-...` suffix before changes, and invalid configuration is left intact
with an error.

Configure one server per computer and VS Code storage profile. That entry works
across sketches in the same profile. Each user runs setup on their own computer.
**Manual setup instructions** opens matching configuration blocks if you prefer
to edit the files yourself.

## Enable, use, and disable

Use a local VS Code window and local sketch files. Remote SSH, WSL, container
workspaces, and clients running on another computer are not supported by this preview.

1. Open a local sketch folder in a local, trusted VS Code window. The first
   workspace folder is the active sketch and must contain a matching
   `sketchName.ino` or `sketchName.pde` file. Use **Add as Active Workspace Folder**
   when necessary.
2. Complete Arduino CLI setup. Select a board or build profile in Arduino Home for
   board details, board examples, and compilation.
3. On **AI integration**, turn on **Enable AI integration** and wait for
   **Ready in VS Code**. The extension has registered the sketch for client
   connections. Choose your client's setup button, then follow the steps shown
   with the setup confirmation to load the server in that client.
4. Select **Copy test prompt** and paste it into your chosen client. In the
   client's tool call details, check that Arduino Maker Workshop's
   `list_connected_sketches` returned your sketch's path. If there are several
   sketches, choose yours by path. Check that the `get_project_context` result
   matches the board or build profile selected in Arduino Home. See
   [AI prompts](AI_PROMPTS.md) for other tasks.
5. Turn off **Enable AI integration** to revoke access and prevent automatic
   reconnection in all windows sharing this VS Code profile. Closing one sketch
   window ends only that window's session. Reopening a trusted sketch restores its
   availability while the integration is enabled. Saved client entries remain.

The Command Palette also provides **Arduino Maker Workshop:
Enable AI Integration**, **Disable AI Integration**, **Set Up AI Client**, and
**AI Setup Instructions**. The user setting is `arduinoMakerWorkshop.ai.enabled`.

When switching to another trusted local sketch, reuse the same client entry.
Several different sketches can be available at once.
Repeat setup if you move to another computer or VS Code storage profile, or if
your VS Code installation path changes.

When several sketches are available, tell your assistant which one to use. If the
same sketch is connected in more than one VS Code window, close its extra windows
before requesting an operation. After a VS Code restart, your client reconnects
on its next request once the extension is ready. If compilation or upload was interrupted,
request it again; interrupted operations are never retried automatically.

## Compilation

AI compilation follows the **Verbose Compile** setting
(`arduinoMakerWorkshop.verboseCompile`) and can be canceled in VS Code.
For assistant builds, set the build output directory inside the sketch folder.
Use the extension's Compile command for projects that depend on a configured
pre-compile script.

Arduino CLI Output keeps showing new output throughout compilation, upload, and
board-platform and library installation. For long logs, it removes older entries
and keeps the most recent output visible, with a note when earlier entries have
been removed.

## Available tools

Describe the action and name the sketch you want to use. Your assistant selects
the appropriate tool; you do not need to enter tool arguments yourself.
The [prompt guide](AI_PROMPTS.md) shows how to use these capabilities to understand
a project, investigate build problems, find libraries, and inspect runtime output.

| Tool | Behavior |
| --- | --- |
| `list_connected_sketches` | Shows sketches available in your running VS Code windows. |
| `get_project_context` | Shows the sketch's board, profiles, declared dependencies, build settings, and configuration issues. |
| `list_dependencies` | Compares installed core and library versions with the selected profile's requirements. |
| `list_boards` | Lists available Arduino boards without changing your board selection. |
| `list_ports` | Lists connected ports without opening a serial monitor or changing your port selection. |
| `get_board_details` | Shows the selected board or requested profile's board options, defaults, and current values. |
| `search_platforms` | Searches configured Arduino board-package indexes by name or platform ID. Reports available versions and the shared installed version when known. |
| `install_platform` | Installs an exact indexed platform version in the shared Arduino CLI package location after checking any selected profile's requirements. Reports the installation outcome. |
| `search_libraries` | Searches the Arduino library index and shows available versions without installing libraries. |
| `install_library` | Installs an exact indexed library version and its dependencies in the shared user libraries. Checks any selected profile's declaration first and reports the outcome. |
| `create_build_profile` | Compiles the current board configuration or an optional existing profile, then saves a new named profile in `sketch.yaml` with the board options and exact dependency versions reported by that compilation. Reports the saved path and dependencies. |
| `duplicate_build_profile` | Copies an explicitly named existing profile to a new name in `sketch.yaml`, including its declared settings, without compiling. Reports the saved path and declared dependencies. |
| `select_build_profile` | Makes an existing named profile active for the sketch and refreshes Arduino Home and the status bar. Reports the previous and new selections, or that the requested profile was already active. Leaves the YAML default and profile contents unchanged. |
| `list_examples` | Lists names and paths of board and installed-library examples, optionally filtered by library name. It does not open, copy, or run them. |
| `compile_sketch` | Compiles the requested sketch and profile with live output in VS Code, returning errors and warnings with source locations, flash/RAM usage, libraries and board platforms used with their versions and paths, the Arduino CLI version, and build artifact paths when available. You can also request a clean build. |
| `upload_sketch` | Uploads a successful current AI build to an explicit detected local serial port. Checks the sketch/profile, board configuration, Arduino CLI, and recorded build files, then returns progress, the upload outcome, logs, and build/artifact identity. Distinguishes CLI upload completion from any subsequent build-verification failure. It does not compile or change selections. |
| `decode_esp32_backtrace` | Decodes a pasted ESP32 crash log using the matching sketch/profile build, returning functions, files, and line numbers where available. It does not compile or access your board. |
| `capture_serial_output` | Captures serial text from an explicit port at a specified baud rate, for a limited duration and output size. Opens the AI Serial Capture panel with a live preview and Stop capture button. Returns the collected text, timing, stop reason, and any truncation when capture finishes. |
| `reset_and_capture_serial` | Opens the selected native ESP32 USB Serial/JTAG port, confirms it is listening, applies one reset signal, and captures startup text. Shows the same AI Serial Capture panel. Reports reset-signal outcome, reconnection, and possible gaps, without compiling or uploading firmware. |
| `start_serial_monitor` | Opens and starts VS Code's visible Serial Monitor on an explicit detected local serial port at the requested baud rate. Leaves it running after the request and reports its state; it does not return the monitor's text to the assistant. |
| `stop_serial_monitor` | Stops VS Code's Serial Monitor on an explicit local serial port, including a port whose board has been unplugged. Reports whether monitoring was stopped or was not running. |

This integration does not currently provide OTA/network uploads, uploads through
a programmer or requiring authentication fields, general-purpose board reset or erase,
bootloader flashing, continuous serial streaming to the assistant, sending serial commands,
or installation from Git repositories, ZIP files, direct URLs, or local paths.

### Compile results

Compile results retain up to 64 KiB each of recent standard output and error output
and report when details are unavailable or shortened. These result limits do not
stop live output in VS Code.
Memory summaries recognize standard English and French Arduino CLI output;
other formats may leave flash/RAM usage unavailable. Artifact paths include only
new or changed files from a successful build whose inputs stayed unchanged;
unchanged cached files are omitted.

Used libraries and board platforms come from this compilation's output, rather
than the installed-package inventory. Enable **Verbose Compile** to have Arduino
CLI report the used libraries and platforms after successful builds. Versions and
installation paths are included when reported; unsupported or incomplete output
can leave these details unavailable or partial.

### Create or duplicate build profiles

Save your sketch and configuration first, choose a new profile name, and wait for
other Arduino operations to finish. Names must start with a letter or number and
contain 1 to 64 letters, numbers, dots, underscores, or hyphens. `default_profile`
is reserved. On Windows, names cannot end in a dot or differ from an existing
profile only by letter case or trailing dots.

`create_build_profile` compiles the current board configuration, or the existing
profile named for this request, before saving anything. It records the board
options, exact used platform and indexed-library versions, and required platform
index URLs. Missing entries in Arduino CLI's profile dump are completed only when
that same compilation reports sufficient dependency evidence. A missing platform
index URL can be verified against a configured, locally cached package index
containing the exact used platform version. Profile compilation
may download dependencies. Arduino CLI buffers this operation's compiler output;
the output appears when compilation finishes, and the request can be canceled.

Creation rejects local or unversioned dependencies, incomplete or conflicting
metadata, custom build-property overrides, and optimization for debugging. Version
pins do not verify modified installed libraries or guarantee identical binaries.
The new profile does not copy the current upload port or programmer settings.

`duplicate_build_profile` copies the source profile's declared settings, including
any explicit port, programmer, custom build properties, and dependency declarations.
It does not compile, resolve unpinned versions, or verify that the copy builds.
Use it to make a second configuration from an existing profile.

Both tools preserve existing profiles, comments, defaults, and selections in Home,
then refresh the profile list. They reject an existing destination name, unsaved or
concurrently changed configuration, and unsupported YAML such as aliases or tags.
If profiles are disabled, enable them in Home first. Large profile files are
limited to 256 KiB, and creation stops if its compiler JSON output exceeds 8 MiB.
The result explains a failure without overwriting the destination or retrying.
After saving a profile, ask the assistant to compile it before uploading firmware;
profile creation does not produce an upload-ready AI build record.

### Select the active build profile

`select_build_profile` saves an existing profile's exact name as the active
selection in `.vscode/arduino.json`. Arduino Home and the status bar show that
selection, and later requests without an explicit profile use it. Selecting the
already active name reports that no change was needed.

Save the sketch and configuration first and wait for other Arduino operations to
finish. Profiles must be active in `sketch.yaml`; if they are disabled, enable them
in Home first. Choose an existing named profile from the project context.
`default_profile` is a reserved selector and is not accepted by this tool.
Unknown profiles, invalid configuration, unsaved edits, and concurrent changes
are rejected.

The selection tool updates saved local configuration without compiling, uploading,
resetting the board, or changing Serial Monitor state. It preserves profile contents
and the `default_profile` declared in `sketch.yaml`.
An optional profile argument on compilation or inspection applies only to that
request; it does not change the active selection. Creating or duplicating a profile
also leaves the selection unchanged. Ask to make the new profile active as a
separate step, or include both actions in one prompt.

### Firmware upload

Compile through your assistant first, then upload that successful current build.
Save the sketch and keep its sources, board configuration, profile, and build files
unchanged between compilation and upload. Upload compares the requested target and
Arduino CLI with the build record and verifies source and artifact hashes.
A missing, changed, or mismatched build is rejected; upload does not rebuild it or
accept an arbitrary firmware file.
Source-content checks cover the sketch's source files and its root `partitions.csv`.
Recompile after changing external libraries, installed board packages, or custom
build assets; their contents are not included in these checks.

The build must contain a sketch-named `.bin`, `.hex`, or `.uf2` file directly in
its build output folder. ELF-only builds, unrecognized firmware formats, and
nested artifact layouts are not supported by this tool. The upload identity
describes the verified build files; it does not insert an identifier into firmware.
ESP32 uploaders can create `*_flashed.bin` reference copies of recorded firmware.
These recognized copies do not invalidate the build; the original firmware files
are still verified.

List connected ports and specify the exact local serial address, such as `COM5`,
`/dev/ttyUSB0`, or `/dev/cu.usbmodem1101`. The port must be detected when the request
runs. The optional profile name selects an existing profile for this request;
otherwise the sketch's current board or resolved profile is used. The explicit
port applies to this upload, even when a profile declares a different port.
Selections in Home and profile declarations stay unchanged.

This tool supports ordinary local serial uploads. Use the extension's normal
upload workflow for OTA/network uploads, programmers, or authentication fields.
The installed board platform's upload process may reset the board as part of
flashing. A detected port does not prove the connected hardware matches the
sketch's board configuration.

Wait for other compilation, upload, package installation, or serial capture
operations to finish. If VS Code's Serial Monitor is using the requested port,
upload stops it and leaves it stopped. Ask your assistant to start Serial Monitor
afterward if needed; another application can still keep the port busy.

Preparation has a 30-second limit, and the complete request has a 10-minute limit.
The result retains up to 64 KiB each of standard output and error output and reports
truncation when either limit is exceeded.

The result includes the requested target, upload outcome, elapsed time, bounded
logs, and the verified build/artifact identity when available. A successful result
records what was uploaded; it does not prove which firmware is currently running
or that the firmware behaves correctly. Use serial output or your own tests to
check its behavior.

If Arduino CLI completes the upload but the following build verification fails,
the result distinguishes those outcomes and retains the submitted build identity.
The board may already be programmed, but the integration cannot confirm that the
completed upload still matches that build. It does not retry the upload.

Cancel in VS Code or your AI client. A failed or canceled upload may have partially
changed the device's firmware. Interrupted uploads are never retried automatically;
check the result and board state before requesting another upload.

### ESP32 crash decoding

Use a successful AI compilation for the same sketch, board, and profile as the
firmware that produced the crash. Keep that build and its source files unchanged.
Save your sketch files and wait for any compilation or upload to finish first.
The decoder uses its matching ELF file and installed ESP32 toolchain; it does not
download tools or rebuild. Recompiling after a crash can produce a different ELF,
so do not assume a new build matches an earlier crash. The assistant cannot check
which firmware is running on your board.

Paste the relevant crash section, up to 8 KiB of UTF-8 text, including its backtrace or
exception program counter. Decoding covers up to 128 unique program-counter
addresses and reports unresolved frames when symbols or
source locations are unavailable. Unsupported boards, missing tools, and missing,
changed, or mismatched builds are reported without substituting another build.
Paste a log you recorded yourself, or ask the assistant to capture serial output
first. If the assistant uploaded the firmware, retain that matching compilation
for decoding; do not compile again merely to decode its crash.

### Serial capture

List connected ports first and choose the board's serial port and the baud rate
used by its running firmware. Capture uses 8 data bits, no parity, and 1 stop bit
(8-N-1). It accepts integer baud rates from 300 to 2,000,000; the installed serial
monitor must support the chosen rate. No board selection, build, or profile is
required. The assistant cannot verify that the firmware running on that port
belongs to the current sketch.

Specify a duration from 1 to 60 seconds and an output limit from 1 to 64 KiB.
Capture stops when either limit is reached. Its duration includes CLI startup;
the elapsed time also includes releasing the port. Output is UTF-8 text and may
include CLI startup messages. An unfinished final line may be omitted when capture
stops, and the result reports truncation. Empty output does not prove the port
opened successfully; check the baud rate and that the firmware prints lines.

Both capture tools automatically open an **AI Serial Capture** panel in VS Code.
It shows a redacted preview of complete text lines, the requested port and capture
settings, and the current status. The panel follows the capture already in progress;
it does not open another serial connection. The assistant receives the bounded
transcript only when capture finishes, rather than receiving each live line.

To finish early while testing buttons or a touchscreen, press **Stop capture**
in that panel. This completes collection and returns the text collected so far to
the assistant for analysis, with a successful result and stop reason `user_stop`.
The time and output limits still apply and may end capture first. After cleanup,
the panel displays the final transcript, status, timing, stop reason, and any
truncation or errors. **Copy** and **Save** are available for the finished output;
Save lets you choose the destination. Only the latest capture is retained in memory,
until the next capture or VS Code reload. Closing the panel does not stop capture.
To reopen it, run **Arduino Maker Workshop: Show AI Serial Capture** from the
Command Palette.

Wait for compilation, upload, or library operations to finish first. If VS Code's
Serial Monitor is using the requested port, capture stops it and leaves it stopped;
ask your assistant to start it afterward if needed. Other applications can keep the port busy.
Compilation and upload in this extension's window are blocked while capture runs.
You can also cancel capture in VS Code or your AI client. Cancellation is different
from **Stop capture**: the result remains canceled, and delivery of partial output
to the assistant is not guaranteed after cancellation or client disconnect.
Completion, cancellation, client disconnect, and detected device removal release
the capture process.

Capture sends no serial commands and does not intentionally reset the board, but
opening a serial port can reset some boards. It does not upload firmware or change
your selected port or profile. Interrupted capture is never restarted automatically.

### Watch live output in VS Code

`start_serial_monitor` opens and focuses Microsoft's Serial Monitor extension in
VS Code, then starts monitoring. VS Code installs Serial Monitor alongside
Arduino Maker Workshop. Keep the extension enabled to use the tool.
Specify a detected local serial port and the firmware's baud rate, from 300 to
2,000,000. The monitor uses 8-N-1 and no line ending for manual input. These tools
send no serial data. No board selection, build, or profile is required, and your
Arduino Home port and profile selections stay unchanged.
Starting stops an existing monitor on that same port before applying the requested
settings. Monitors on other ports stay unchanged.

Once the start request succeeds, the visible monitor keeps running after the
assistant's request ends or its client disconnects. You can stop it yourself or
ask the assistant to call `stop_serial_monitor` for that exact port. Stopping works
even if the board has been unplugged; it still requires the trusted sketch
connection and working Serial Monitor extension.
Stopping releases the connection but leaves the Serial Monitor panel open.
Capture and upload can also stop the monitor when they need the same port. Other
programs may still keep that port busy.

The result reports the requested port, settings for a start request, and monitor
state. It does not include the monitor's transcript or let the assistant keep
reading it. For analysis, request a bounded serial capture instead. Opening or
closing the port may reset some boards, although these monitor tools do not send
an intentional reset signal or upload firmware.

Wait for other Arduino operations to finish before starting or stopping the
monitor. Cancel from VS Code or your AI client if necessary. The Serial Monitor
request waits up to 30 seconds, including preparation. Its API cannot cancel an
action already submitted: a timed-out or canceled request can report that it is
still pending, with its final state unknown. Other Arduino
operations stay blocked until that action and any cleanup finish. If a canceled
start finishes late, cleanup attempts to stop the monitor it opened; a transient
monitor window can still appear. A successfully completed start remains running
until you stop it or another operation takes the port.

Starting and stopping the visible monitor use the integration directly; no
computer-control skill is needed. For a supported ESP32, your assistant can first
complete `reset_and_capture_serial`, release its capture connection, and then
start the visible monitor. Startup text from the capture is returned to the
assistant, not copied into the monitor pane. Messages during the handoff can be
missed. If reset or capture fails, the assistant should report that result without
repeating the reset or automatically proceeding to start the monitor.

### Restart firmware and inspect startup

`reset_and_capture_serial` supports ESP32 boards connected through their native
USB Serial/JTAG interface (USB VID `303A`, PID `1001`). Select an ESP32 board or
profile in Arduino Home, list ports, and specify that interface's exact port and
the baud rate used by your firmware. USB-to-serial adapters and other reset
methods are not supported by this tool. It uses Arduino's installed builtin
serial-monitor helper and does not accept an executable path. CLI discovery during
preparation can initialize built-in tools, as described below.

The tool confirms the serial connection is open and listening before applying
one reset pulse. The capture window is 1 to 60 seconds, starting with that reset
attempt, and includes any reconnection time. Output is limited to 1 to 64 KiB.
Preparation and cleanup add to the reported elapsed time. The tool sends no
firmware commands and does not compile, upload, erase, or change your selections.
The **AI Serial Capture** panel shows startup lines as they arrive, then the final
bounded transcript and reset details. You can press **Stop capture** to finish
collection early and let the assistant analyze the available text. This does not
undo or repeat a reset; the reported reset outcome still matters. Copy, Save, and
panel retention work as described under [Serial capture](#serial-capture).

If USB disconnects, the tool waits up to five seconds within the remaining capture
window for the original port with matching available device metadata. It does not
switch to another port or repeat the reset. Reconnection, truncation, or interrupted
capture can leave startup messages missing; the result reports this uncertainty.
USB metadata does not prove which firmware is running.

The reset outcome distinguishes a reset that was not attempted, acknowledged
reset-control operations, and an uncertain reset. A sent reset signal does not
prove that firmware initialized successfully. Ask your assistant to inspect the
captured startup messages and identify missing evidence as inconclusive.

Other Arduino operations must finish first. An existing VS Code Serial Monitor
on the port is stopped and left stopped. Cancel from VS Code or your AI client;
cleanup attempts to release the reset signal and closes the capture resources.
You can then ask the assistant to start the visible Serial Monitor as a separate
step after successful capture, as described above.
Cancellation cannot undo a reset already sent. Early boot messages can still be
missed when USB disconnects or the operating system changes control signals while
opening the port.

### Boards, libraries, and examples

Board details and examples use normal Arduino CLI installations. Install the
platform in the shared Arduino CLI package location before requesting its options
or examples. You can ask for board examples, installed-library examples, or both;
both are returned by default. Library-only examples and library search do not
require a selected board. These requests do not change selections in Home.

Library search may refresh the Arduino library index and need network access.
Discovery may also download indexes and built-in tools while Arduino CLI starts;
it does not install libraries or board platforms. If the CLI returns suggestions
instead of matches, the assistant reports that versions are unavailable.

Results are limited: library search returns up to 20 libraries and example listing
up to 50 examples by default. You can request up to 100 of either. The assistant
reports incomplete or shortened results, including omitted versions or board
options. Refine a library search or ask for examples from one exact library to
narrow a large result.

### Board-platform search and installation

Search the configured Arduino package indexes by name or platform ID, even
before choosing a board. Add any required third-party package index in
**Boards Manager** under **Additional Boards URLs** before searching. The search
returns up to 20 platforms by default. Ask for up to 100 or refine a broad query.
The assistant reports when results are incomplete. If Arduino CLI reports index
problems that block installation, resolve them in Boards Manager and search again.

Choose an exact platform ID such as `arduino:avr` and an available version.
Installation may need network access to download the platform and required
tools. It uses the package location shared by Arduino sketches using
the same Arduino CLI configuration. Installing a different version can replace
the shared version used by other sketches.

For the profile checks, installation uses the named profile in your request,
the active profile in Arduino Home, or the default in `sketch.yaml`, in that
order. If a profile applies, it must declare the platform and the requested
version must match any pin. The operation preserves profile declarations and
board selections. The shared installation makes the platform available for
board details and examples. Compilation can obtain the profile's declared
dependencies in its separate cache. After changing a shared platform, recompile
sketches that use it before uploading again.

Save your sketch and wait for other Arduino operations to finish before
installing. Follow progress in Arduino CLI Output and use the VS Code progress
notification to cancel. Boards Manager refreshes after an installation attempt
when Arduino CLI can read the updated inventory. The result
reports whether the requested version was installed, was already present, or
could not be installed or verified. A failure or cancellation may leave package
changes, which the assistant reports when it can observe them. Interrupted
installations are never retried automatically.

### Library installation

Search first, then request one exact indexed name and version. Installation uses
the Arduino CLI user-library location shared by sketches using that toolchain;
it is not a private copy for the current sketch. A different installed version
can be replaced, and Arduino CLI also installs required dependencies. Network
access may be needed. The assistant reports installation failures and any
incomplete verification; interrupted requests are never retried automatically.

With a selected or requested profile, the library must be declared as an indexed
dependency, and the requested version must match any pin. Missing, local-only,
conflicting, or incomplete declarations are rejected before installation. An
unpinned declaration permits the requested version but remains unpinned.
Installation does not edit `sketch.yaml` or populate the profile's separate
dependency cache; compiling a profile lets Arduino CLI obtain its declared
dependencies. Save your sketch files and wait for any compilation, upload, or
other library operation to finish before installing.

### Profiles and dependencies

Profile inspection does not change the profile selected in Home.

The assistant can show default and selected profiles, required core and library
versions, and whether matching versions are installed. Without a selected profile,
there are no profile requirements to compare; this check does not scan your source
code for library includes. Local library directory declarations are shown, but
their contents and versions are not inspected.

Profile builds can use their own separate dependency installations. A core or
library reported as missing from the normal installation does not necessarily
mean the profile will fail to compile. To see dependencies a build actually uses,
ask for compilation and its reported libraries and board platforms.

The assistant reports when dependency information is incomplete or too large to
display. Checking dependencies does not compile, change project settings, or
install the profile's requirements. Arduino CLI may download indexes and built-in
tools while preparing the installed package list.

## Client setup

Use the AI integration page's setup buttons for guided configuration. The
confirmation and next steps appear on the page. Finish those steps in the chosen
client before sending the test prompt. For manual configuration, open
**Manual setup instructions** and copy the matching TOML
or JSON example from your generated document, without the Markdown
code fences. If the destination file already contains settings, preserve them
and merge only the `arduino_maker_workshop` server entry. Replace an existing entry
with that same name; do not add duplicate TOML tables, JSON keys, or root objects.
Keep the generated quoting and escaping when editing a configuration file,
including doubled Windows backslashes. The optional form fields described below
use raw values instead.

Use the paths in your own setup document wherever a placeholder appears below.
Do not copy another user's paths. Keep the generated `command`, `args`, and `env`
together: the environment setting lets the included VS Code runtime run the
connector without opening another VS Code window.

### Copilot / VS Code

Choose **Use with Copilot**, then select **Arduino Maker Workshop** in VS Code's
MCP server list. Start it if needed, then enable its tools in the Copilot tool
picker. If automatic registration is unavailable in your VS Code version, use
**Manual setup instructions**. Older VS Code versions may not support MCP.

For manual setup, run **MCP: Open User Configuration** from VS Code's Command
Palette. In the profile's `mcp.json`, merge
the generated server entry into the existing `servers` object, replacing an entry
with the same name if present. If the file is empty, paste the full JSON block:

```json
{
  "servers": {
    "arduino_maker_workshop": {
      "type": "stdio",
      "command": "<VS Code runtime executable>",
      "args": ["<stable-launcher.cjs>", "--session-dir", "<private-ai-bridge-directory>"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

Save the file, then use **MCP: List Servers** to start or restart Arduino Maker
Workshop. Follow the [prompt guide](AI_PROMPTS.md) to select and inspect a connected
sketch. See [official VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

### Codex desktop, IDE, and CLI

The desktop app, IDE extension, and CLI share MCP configuration when using the same
user account and configuration location on your computer. You do not need to add
the same server separately in each one.

**Set up Codex** handles this file for you, including `tool_timeout_sec = 900`.
After setup, open **Settings > MCP servers** in Codex desktop and choose
**Restart** for Arduino Maker Workshop. If the server is missing from the list,
quit and reopen Codex. For Codex in the IDE or CLI, restart the Codex client.

For manual setup, open `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml` on Windows) and
paste the generated TOML block. If `[mcp_servers.arduino_maker_workshop]` already
exists, update its `command`, `args`, `env`, and `tool_timeout_sec` instead of
adding another table. Merge `ELECTRON_RUN_AS_NODE` into any existing environment
settings, preserving unrelated variables, tool permissions, and server tables.
The example below contains placeholders; the setup
document supplies your actual paths:

```toml
[mcp_servers.arduino_maker_workshop]
command = "<VS Code runtime executable>"
args = ["<stable-launcher.cjs>", "--session-dir", "<private-ai-bridge-directory>"]
env = { ELECTRON_RUN_AS_NODE = "1" }
tool_timeout_sec = 900
```

Save the file, then follow the Codex restart steps above. Use
**Copy test prompt** on the AI integration page to check the connection before
requesting a compile.

`tool_timeout_sec = 900` is a client setting, not a command argument. It allows
up to 15 minutes for a tool request, including compilation. Codex's own tool permissions
still apply. See [official OpenAI MCP setup](https://learn.chatgpt.com/docs/extend/mcp).

#### Optional alternative: Codex desktop form

Use this form instead of editing TOML if you prefer entering individual fields.
First enable AI integration in VS Code and open **Manual setup instructions**. Then:

1. Open **Settings > MCP servers** and choose **Add server**, or edit an existing
   Arduino Maker Workshop entry.
2. Give it a name such as `arduino_maker_workshop`, choose **STDIO**, and set
   **Command** to the full VS Code runtime executable path from your generated
   setup document, without surrounding quotes.
3. Add these three **Arguments** as separate entries, in this order, using the
   values from your generated document:

   | Entry | Value |
   | --- | --- |
   | 1 | The full path to `launcher.cjs` |
   | 2 | `--session-dir` |
   | 3 | The full path to your `ai-bridge` storage directory |

   Paste the raw value into each argument field. Do not add surrounding quotes,
   brackets, commas, or JSON escaping. A path containing spaces is still one
   argument. Keep ordinary Windows backslashes as shown in the raw-value section
   of the generated document.
4. Add the environment variable `ELECTRON_RUN_AS_NODE` with value `1`. If the form
   does not provide an environment field, use the complete generated TOML block
   in `config.toml` instead.
5. Save the configuration, then choose **Restart** for Arduino Maker Workshop.
6. Use **Copy test prompt** on the AI integration page to check the connection.

For compilation, also set `tool_timeout_sec = 900` in this server's `config.toml`
table and restart it. Do not enter that setting as a fourth argument.

### Claude Code

**Set up Claude Code** handles its user configuration for you. After setup, start
a new local Claude Code session and use `/mcp` to check the
`arduino_maker_workshop` server before sending the test prompt. Project-specific
overrides and disabled-server choices are preserved and can take precedence over
this user entry.

For manual setup, close Claude Code, then open its user configuration, `~/.claude.json`
(`%USERPROFILE%\.claude.json` on Windows). This file applies across projects.
Merge the generated `arduino_maker_workshop` entry into its top-level `mcpServers`
object, replacing an existing entry with the same name. Preserve all other
settings and server entries. If the file is empty, paste the full generated JSON
block. This is Claude Code's configuration, not Claude Desktop's settings file:

```json
{
  "mcpServers": {
    "arduino_maker_workshop": {
      "type": "stdio",
      "command": "<VS Code runtime executable>",
      "args": ["<stable-launcher.cjs>", "--session-dir", "<private-ai-bridge-directory>"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

Save the file and restart Claude Code. Use `/mcp` to check the server, then follow
the [prompt guide](AI_PROMPTS.md) to select and inspect a connected sketch.
Claude Code also supports the alternative `claude mcp add-json --scope user` command; it takes
one server's JSON object without the `mcpServers` wrapper and requires shell
quoting. See [official Claude Code user configuration](https://code.claude.com/docs/en/mcp#user-scope)
and [JSON configuration](https://code.claude.com/docs/en/mcp#add-mcp-servers-from-json-configuration).

### Changing computers or VS Code location

Run your client's setup button again if you move to another computer or VS Code
storage profile, or if your VS Code installation path changes. Restart the client
after setup. For manual configuration, copy the complete matching block from the
newly generated setup document, including `command`, `args`, and `env`.

## Troubleshooting

- **No sketches are available:** Keep the sketch open in VS Code, trust the
  workspace, complete Arduino CLI setup, and check that AI integration is enabled.
- **The same sketch is connected more than once:** Close its extra VS Code
  windows and retry.
- **Two Arduino Maker Workshop servers appear in your client:** Use the
  `arduino_maker_workshop` entry created by automatic setup. Disable duplicate
  entries, test the connection, then remove the duplicates.
- **The client's tool list differs from this guide:** Restart its MCP server or
  fully quit and reopen the client while the sketch remains open in VS Code.
- **The client loads the server but reports a sketch connection authentication
  error:** In the VS Code window for that sketch, run **Developer: Reload Window**
  from the Command Palette. Wait for **Ready in VS Code**, then send the test
  prompt again.
- **The server cannot start after moving or reinstalling VS Code:** Run the
  matching client setup button again, then restart the client to use the current
  runtime path.
- **Compilation cannot start:** Save your sketch files, check the selected board
  or profile, and wait for any other compilation or upload to finish. Build output
  must stay inside the sketch folder. Linked source folders and very large source
  trees can prevent AI compilation; follow the reported error.
- **Upload rejects the build:** Compile the same sketch and profile through your
  assistant, then upload without changing its sources, board settings, or build
  files. A normal extension build alone does not provide the AI upload record.
- **Upload cannot use the port:** Refresh the connected ports and use the exact
  detected local serial address. Close other applications using it. Uploads through
  programmers, network ports, or authentication fields need the normal extension workflow.

## Privacy

Your assistant receives the requested project information and command output.
The extension filters common credential fields, but this is best-effort filtering;
avoid putting secrets in build flags or printing them in compiler output. Keep
generated client configuration and the AI bridge storage folder private, and do
not add them to shared project files.
