# Practical AI prompts for your Arduino projects

Start with the connection check, then copy the prompt for the goal you want to
achieve. Replace text in square brackets with your own values. You can describe
your goal in your own words; you do not need to know tool names.

Keep your sketch open in a trusted VS Code window with AI integration enabled.
In [WSL](AI_ASSISTANTS.md#using-wsl), run your client in the same distribution
and under the same Linux user as Arduino Maker Workshop.
See [AI assistant setup](AI_ASSISTANTS.md#enable-use-and-disable) for prerequisites.
These examples use capabilities available in the current preview, including local
serial firmware upload. The bridge can send named tests to compatible developer
firmware with separate permission. Source edits and arbitrary serial writes are
outside the bridge's capabilities.

## Check my assistant connection

When the AI integration page shows **Ready in VS Code**, choose your client's
setup button and complete the steps on the page. Select **Copy test prompt** and
paste it into that client.

> Which Arduino sketches are open in VS Code? If there's one, show its path and
> selected board or build profile. If there are several, ask me which one to
> inspect. If the connection fails, show me the error.

Open the client's tool call details. Check that Arduino Maker Workshop's
`list_connected_sketches` returned your open sketch's path. If several sketches
are listed, choose the matching path. Check the `get_project_context` result
against the board or build profile in Arduino Home. If a call fails or returns
no sketches, see [troubleshooting](AI_ASSISTANTS.md#troubleshooting).

## Get oriented in a project

> Help me get my project ready to compile. Show my connected Arduino sketches;
> if there is more than one, ask which one I want to work on. Explain that sketch's
> board, available build profiles, and any configuration or dependency issues I
> should address before compiling.

**What you get:** The available sketch names and paths, followed by a summary of
the chosen project's configuration and its declared dependencies compared with
installed versions. If several sketches are listed, reply with the intended path;
that is "my current sketch" in the remaining prompts.

Profile builds can obtain dependencies in separate storage. A package missing from
the normal installation does not by itself mean a profile cannot compile.

## Check my board settings and connection

Replace `[board model]` with the model printed on your board or its product name.
Board-option details require a selected board or profile and an installed board
platform. Use the platform installation prompt below or install it through
Boards Manager.

> My current sketch is for [board model]. Show the available boards and connected
> ports, then inspect my sketch's selected board options and their valid values.
> Help me identify settings or port choices I need to confirm before using it.

**What you get:** Available board entries, detected ports, and the selected board's
current options and defaults. The assistant can highlight a configuration mismatch
or ambiguity; it does not change your selections or prove which physical board is
attached. Use the exact detected port address for upload or serial capture below.
In WSL, choose a Linux port that appears in this list.

## Set up the board platform my project needs

Replace `[platform name or ID]` with the vendor's platform name or the exact ID
shown in your project's dependencies. If the vendor uses its own package index,
add it in **Boards Manager** under **Additional Boards URLs** first.

> For my current sketch, find the Arduino board platform matching [platform name
> or ID]. Show the exact platform IDs and available versions, and tell me which
> version my selected build profile requires if it pins one. Let me choose the
> platform and version before installing anything.

The assistant lists matching platforms from the configured package indexes, with
IDs in `package:architecture` form, available versions, and the installed version
when known. It can compare those versions with your profile's declared requirements.

Save your sketch and wait for other Arduino operations to finish. Replace
`[platform ID]` and `[version]` with a matching ID and exact version from the
search. If a profile is selected, use a platform it declares and match any pin.
To check a different existing profile, add "using the [profile name] profile"
and replace `[profile name]` with its exact name.

> Install [platform ID] version [version] for my current sketch. Check the
> profile's requirements first. Tell me whether the requested version is now
> installed, whether it was already present, or what prevented installation.
> Keep my current board and profile selections.

Follow live progress in Arduino CLI Output. The installed platform is shared
with other sketches using the same Arduino CLI configuration. Check **Boards
Manager** for the installed version, then use the board settings or examples
prompts with the relevant board or profile selected. If installation fails or
you cancel it, the assistant reports any package changes it can verify. See
[board-platform search and installation](AI_ASSISTANTS.md#board-platform-search-and-installation).

## Find a library for a feature I want to add

Replace `[search terms]` with a sensor model, library name, or feature keywords.

> I want to add support for [search terms] to my current sketch. Search the Arduino
> library index and compare the relevant matches using their descriptions and
> available versions. Show the exact names so I can choose one to install.

**What you get:** A shortlist from the library index and available versions.
Searching installs nothing and may need network access. A matching description is
a starting point; it does not establish that the library works with your hardware.

## Install the library version my project needs

Use an exact `[library name]` and `[version]` returned by the search above. Save your
sketch and wait for other Arduino operations to finish. If a profile is selected,
the library must already be declared there and match any pinned version.

> Install [library name] version [version] for my current sketch. Check its selected
> profile's requirements first, and tell me whether that version is now installed
> or what prevented the installation.

**What you get:** Installation of that indexed version and its required dependencies,
or a report that it is already installed or conflicts with the profile. Follow live
installation output in Arduino CLI Output; long logs keep the latest entries.
Installation uses shared user libraries and can replace a version used by other
sketches. It does not edit profile declarations or populate a profile's separate
dependency cache.

To target another existing profile, add "using the [profile name] profile" and
replace `[profile name]` with a name from your project's profile list.

## Find an example to start from

Board examples require a selected board or profile and its normally installed
platform. Library examples come from normally installed libraries.

> Find the examples available for my current sketch's board and installed libraries.
> Group them by library or platform and show their paths so I can choose one to open.

**What you get:** Example names, their source library or platform, and local paths.
The bridge lists examples; it does not read their code, copy them into your project,
or run them. Large lists may be shortened.

If you already know the library, replace `[library name]` with its installed name:

> Find the installed examples from [library name] for my current sketch and show
> where I can open them.

## Check my changes before trying them on the board

Save your sketch and select a valid board or profile in Arduino Home first.

> Compile my current sketch. If it fails, explain the most useful error to address
> first, with its file and line number when available. If a change stops the
> request before compilation or makes the build stale, tell me which input the
> result identifies. If it succeeds, show the reported flash and RAM usage,
> generated firmware paths, and Arduino CLI version.

**What you get**

A build result, recognized errors and warnings, and available memory and artifact
information. Follow live output in Arduino CLI Output in VS Code through
completion. The assistant gets a short preview and can request specific lines
from the log. A change during setup can stop the request before Arduino
CLI runs. A stale build result gives the reason when available and withholds
firmware paths. In either case, finish and save your changes, then request
another compile. Use the upload workflow below to check the firmware on the
board.

If you need to rule out old build output, use this follow-up:

> Rebuild my current sketch from scratch and tell me whether the same problem
> remains. Show the new build result and any generated firmware paths.

This requests a clean compilation. Artifact paths cover newly produced or changed
files from a successful current build; unchanged cached files can be omitted.

## Investigate a build without compiling again

Use these follow-ups in the same conversation after your assistant compiles
your current sketch. Keep the sketch connected and use the latest build,
even if it failed. The assistant uses the build's operation ID for you.

> Show only the errors from that build. Which one should I fix first?

> Show only the warnings from that build. Group repeated warnings by source file.

> Show the errors, warnings, and notes for [source file] from that build. Include
> the line numbers and explain how the messages are related.

> Show me the last 100 lines of that build in order, including any output the
> diagnostics parser missed.

Replace `[source file]` with the filename or a path ending in that filename.
For the next prompt, enable **Verbose Compile** before building. A clean build
helps when the compiler would otherwise reuse a cached object file.

> Show the complete compiler command for [source file] from that build. Join
> any split pieces and point out the include paths and compiler flags. If the
> log has no matching command, tell me why that might be. Do not rebuild.

These requests return matching lines from the same redacted log. Warnings
must have been emitted by the compiler. If anything was omitted, the assistant
can check the [compiler log limits](AI_ASSISTANTS.md#read-the-compiler-log).

## Find what is using space in my ESP32 build

Start with a successful assistant compile for an ESP32 board or profile.
Keep the build output and sources unchanged while inspecting it.

> Analyze my current ESP32 firmware. Show the ten largest functions and static
> RAM variables, the IRAM and DRAM totals, and the largest libraries by
> estimated flash usage. Check whether local paths appear in the loadable
> firmware or only in debugging data. Flag any gaps in the evidence.

To check specific routines, replace the bracketed lists with exact ELF symbol
names. Use the compiler's mangled names for C++ functions where needed.

> Check whether [required symbol names] are linked and [development-only
> symbol names] are absent from this build. Tell me which answers are
> inconclusive and why.

After making changes, keep the same sketch, profile and board in the same
window and try the following.

> Recompile my changes, analyze the new firmware and compare its flash,
> IRAM and DRAM estimates with the last distinct build we analyzed. Identify
> the largest increases and suggest where I should look first.

The comparison uses the previous analyzed ELF. Library estimates need a fresh
linker map. The report explains missing information and leaves the board alone.

## Try my changes on the board

Save your sketch and connect the board through a local serial connection. List
connected ports first and replace `[port]` with its exact detected address, such
as `COM5`, `/dev/ttyUSB0`, or `/dev/cu.usbmodem1101`. Confirm the sketch's board
configuration matches your hardware and wait for other Arduino operations to finish.

> Compile my current sketch, then upload the successful build to [port]. If either
> step fails, explain the problem and stop. Report the upload result and the build
> that was sent to the board.

**What you get:** A compilation followed by upload of its matching current build,
with live output in VS Code through completion, even for long logs, and a result
identifying the target, build files, and any errors. A stale or changed build is
rejected. The upload does not change your selected port or profile, and it does not
verify the firmware's runtime behavior.
If build verification fails after Arduino CLI completes the upload, the result
explains that the board may already be programmed and stops without retrying.

For an existing profile, add "using the [profile name] profile for both compilation
and upload" and replace `[profile name]` with its exact name. The port you specify
is used for this upload even if the profile declares another port.

An existing Serial Monitor on that port is stopped and left stopped. Uploading may
reset the board, and a failed or canceled upload may leave firmware partially
written. Interrupted uploads are not automatically repeated. See
[firmware upload requirements](AI_ASSISTANTS.md#firmware-upload) for supported
targets and build requirements. To watch the uploaded firmware yourself, use the
live-output prompt below after the upload succeeds.

## Find out which dependency versions my build actually uses

Enable **Verbose Compile** in VS Code settings and save the sketch first. This is
useful when an installed version differs from the one you expected the build to use.

> Compile my current sketch and show which libraries and board platforms were
> actually used, including their versions and installation paths. Compare them
> with my selected profile's requirements and point out any reported differences.

**What you get:** Dependencies reported by this compilation, including profile
installations when reported. Paths help identify which installed copy was selected.
Incomplete output is reported as partial or unavailable; an installed-package list
alone cannot establish what a build used.

## Check another build profile without changing my usual setup

Replace `[profile name]` with an existing profile name from your project. Save the
sketch and configuration. Compilation may download the profile's dependencies.

> Show me the default profile in sketch.yaml, the active profile in Arduino Home,
> and which profile you'll use when I request [profile name]. Check that profile's
> board options and dependencies, then compile it. Explain any errors and leave
> Arduino Home unchanged.

**What you get:** The three profile names, with any missing selection called out,
followed by the requested profile's board settings, dependencies and build result.
Board-option inspection needs the platform installed normally, even when
compilation can use a profile's separate installation.

## Switch the profile I am working on

Replace `[profile name]` with an existing named profile from your project's profile
list, rather than the reserved `default_profile` selector. Save your sketch and
configuration and wait for other Arduino operations to finish. If profiles are
disabled, enable them in Arduino Home first.

> Make [profile name] active for my current sketch and show the new selection.
> Leave the default profile in sketch.yaml unchanged.

**What you get:** The saved active profile changes in Arduino Home and the status
bar, or the assistant reports that it was already selected. This does not compile,
upload, or change the profile's contents. Later requests for your current sketch
use this selection unless you name a different profile for that request.

Naming a profile in a compile or inspection prompt applies only to that operation.
Use this prompt when you want to keep working with that profile in Home.

## Save my working setup for later

Save the sketch and configuration first. Replace `[new profile name]` with an unused
name containing letters, numbers, dots, underscores, or hyphens, starting with a
letter or number (up to 64 characters). Avoid the reserved name `default_profile`;
on Windows, avoid trailing dots and names differing only by letter case. Select the
board configuration you want to save in Arduino Home. Creation requires versioned board platforms and indexed
libraries; local dependencies, custom build-property overrides, and optimization
for debugging are not supported by this workflow.

> Save my current sketch's board configuration and dependency versions as a new
> build profile named [new profile name]. Compile it first and save the profile
> only if compilation and dependency checks succeed. Show what was saved and
> leave my current profile selection and defaults unchanged.

**What you get:** A new entry in `sketch.yaml` and the refreshed profile list,
with board options and exact dependency versions reported by the successful build.
Compiler output appears when this operation finishes. A failure leaves the profile
unsaved. Upload port and programmer settings are not added, and version pins cannot
prove installed library files are unmodified or guarantee identical binaries.

To snapshot another existing profile, add "using [source profile name] as the
compile target" and replace that name with one from your project's profile list.
Compiling a profile may download its dependencies. After creation, try the
"Check another build profile" prompt above with the new name to verify it builds.
Compile the new profile through your assistant before attempting an upload.

## Make a second configuration from an existing profile

Replace `[source profile name]` with an existing profile and `[new profile name]`
with an unused name following the rules above. Save `sketch.yaml` first.

> Duplicate [source profile name] in my current sketch as [new profile name].
> Keep the source profile's settings, show the new profile's board and declared
> dependencies, and leave my current profile selection and defaults unchanged.

**What you get:** A separate named copy in `sketch.yaml`, including the source's
explicit port, programmer, build properties, and dependency declarations. This
does not compile or verify those dependencies. The original profile is preserved;
you can edit the copy's settings in Profiles Manager, then ask the assistant to
compile that profile when ready.

To start working with the copy immediately, use this version:

> Duplicate [source profile name] in my current sketch as [new profile name], then
> make the copy active. Preserve the source settings and the default profile in
> sketch.yaml. If either step fails, explain which step failed and stop. Show the
> saved copy and active selection.

This creates the copy, then selects it in Home. If duplication fails, selection
does not run. If the later selection fails, the created copy remains available
and the assistant should report which step needs attention. Neither step compiles.

## Review and change an existing build profile

Enable build profiles and save your work. Replace `[profile name]` with an
existing profile. Board and compiler option changes require the matching
platform version in Boards Manager. Choose a supported option and value
from the board details. Replace the macro name with one your sketch uses.

> Show me the board options for [profile name] in my current sketch. Preview
> setting [board option ID] to [value ID] and defining [macro name] as 1
> for C and C++. Preserve the other flags and show me any partition or
> upload limitations. Leave the files unchanged for now.

For a version change, replace the library name, platform ID and versions
with exact indexed values for dependencies already in that profile. Omit
any changes you do not need.

> Preview changing [library name] to [library version] and [vendor:architecture]
> to [platform version] in [profile name]. Make it the default in sketch.yaml
> while preserving my explicit Arduino Home selection. Show me the changes
> and tell me which checks still require a build.

To replace a complete compiler property, review its current value first.

> Show the C++ extra flags for [profile name]. Preview replacing this property
> with -Wall -O2 and show which existing flags would be removed.

Each preview shows the proposed changes. When the preview you want is still
current, follow up in the same conversation.

> Apply only the last preview for [profile name]. If anything changed, stop
> and show me a fresh preview. After a successful save, compile that profile
> and summarize any errors or warnings. Leave the board firmware alone.

The assistant rechecks the preview before saving. Compilation may fetch
dependencies. If compilation fails, the saved changes remain available for
review.

## Check for local paths before sharing firmware

Use an ESP32 profile with a GCC toolchain that supports path remapping.
Replace `[profile name]` with its name. Review the preview first.

> Preview enabling Remove local paths from firmware for [profile name].
> Keep all my other settings, including compiler flags.

> Apply that preview, clean compile [profile name], then analyze the result.
> Check for local paths in loadable firmware separately from debug information.
> Explain what I should still check before sharing the build.

The report distinguishes paths that could be present on the board from
paths found only in the ELF's debug data or metadata. Detection is approximate.
Precompiled libraries can retain their original source paths.

## Understand what my running board is reporting

Upload firmware using the prompt above or the extension's normal upload workflow
before trying this prompt; it must print serial text lines. Replace `[port]` with
a detected serial address, such as `COM5`, `/dev/ttyUSB0`,
or `/dev/cu.usbmodem1101`. Replace `115200` with your firmware's baud rate and wait
for other Arduino operations to finish.

> For my current sketch, capture serial output from [port] at 115200 baud for
> 10 seconds, with an 8192-byte output limit. Summarize the readings and error
> messages, show the relevant text, and explain why capture stopped.

**What you get:** An **AI Serial Capture** panel shows a redacted preview while
capture runs. When it finishes, the assistant receives the collected text, elapsed
time, stop reason, and any truncation for analysis.
An empty capture is inconclusive. The assistant cannot verify which firmware is
running or infer a physical measurement that the firmware did not report.

Capture stops an existing VS Code Serial Monitor on that port and leaves it stopped.
Opening the port can reset some boards. The capture duration includes startup;
early boot messages may be missed. See [serial capture limits](AI_ASSISTANTS.md#serial-capture)
if you need a different duration or output size.

## Wait for a startup or end-of-run message

Use a detected `[port]`, your firmware's baud rate and messages it prints on
newline-terminated lines. Replace both messages with exact, case-sensitive
snippets. For a single event, omit the second message. Allow enough time in
your AI client for the request to finish.

> Listen on [port] at 115200 baud for up to four minutes. Stop as soon as
> either "[completion message]" or "[failure message]" appears. Keep the
> last 8192 bytes of complete lines. Tell me which message matched and show
> what happened just before it. If the wait expires, report the timeout.

On a supported [ESP32 native USB port](AI_ASSISTANTS.md#restart-firmware-and-inspect-startup)
you can also request one intentional restart.

> Restart my ESP32 once on [port] and wait at 115200 baud for "[startup
> message]" for up to 30 seconds. Report whether the message appeared and
> whether any startup output might be missing. Do not repeat the reset.

The capture panel shows progress. The assistant gets a bounded transcript
and a stop reason even if earlier lines have rolled out of the buffer.

## Run tests on my development board

The board must already run [compatible developer firmware](AI_ASSISTANTS.md#run-developer-firmware-tests).
Replace `[port]` and the baud rate below. Opening a port can reset a board and
stops the visible Serial Monitor on that port.

> Listen on [port] at 115200 baud for the available firmware tests. Show me
> the announced firmware, build ID and test names. Send no test requests.

Review the list and enable **Allow Firmware Tests** in VS Code user settings
only if the requested tests are safe for your setup. The examples below use
the [ESP32 example](examples/FirmwareTests/FirmwareTests.ino). For your own
firmware, substitute its advertised names and supported parameters.

> On the same port at the same baud rate, run only the memory test against
> the firmware and build we just identified. Report the current and minimum
> free heap in bytes. Stop if the identity has changed.

> On that board, run benchmark with 10000 iterations and then memory in one
> suite. Allow up to 30 seconds. Show each result and its metrics, flag any
> failures or skipped tests and tell me whether the whole suite completed.

To compare a change, first run the suite on the baseline build. Give the
updated firmware a different build ID. Keep the same window, board, profile,
port, baud rate and test parameters. Use this next prompt only when you
intend to replace the board's firmware.

> Compile my current changes. If the build succeeds, upload that verified
> build to [port]. Wait for the test announcement at 115200 baud. Check the
> firmware and expected new build ID [build ID] before running the same suite
> once. Compare pass and fail results, elapsed microseconds and free heap
> with the previous build. Report missing measurements and any regressions.
> Do not retry an interrupted upload or test.

The assistant receives per-test outcomes and numeric differences for
comparable runs. Device identity and metrics come from the firmware. A
single timing difference may be ordinary measurement variation.

## Diagnose what happens when I use my board's controls

Use firmware that prints useful messages when you press buttons or use its
touchscreen. Replace `[port]` with the exact detected port and `115200` with the
firmware's baud rate. Wait for other Arduino operations to finish.

> Capture serial output from [port] at 115200 baud while I use the board's
> touchscreen, for up to 60 seconds with a 65536-byte output limit. I'll press
> Stop capture in the AI Serial Capture panel when I'm finished. Then analyze
> the collected messages, explain any errors, and tell me what the messages
> reveal about the actions I tried.

**What you get:** The panel shows complete lines as they arrive, with sensitive
values redacted. Use the board, then press **Stop capture** to return the collected
text to the assistant for analysis. The assistant receives it at the end of capture;
it does not read the live preview. Capture may finish sooner if it reaches the time
or output limit. Adjust the prompt to name the controls you want to test.

After capture finishes, you can **Copy** the output or **Save** it to a file you
choose. The panel retains only the latest capture in memory until another capture
or a VS Code reload. Closing it does not stop capture. Canceling the AI request
is different from pressing **Stop capture** and may prevent the assistant from
receiving the collected text. See [serial capture limits](AI_ASSISTANTS.md#serial-capture).

## Watch my board's live output in VS Code

Keep Microsoft's Serial Monitor extension enabled. VS Code installs it alongside
Arduino Maker Workshop. Replace `[port]` with the exact detected local serial port
and `115200` with your
firmware's baud rate. Wait for other Arduino operations to finish. This works
with supported local serial ports and does not require an ESP32 or selected profile.

> Open Serial Monitor for my current sketch on [port] at 115200 baud and leave it
> running so I can watch the output in VS Code. Use the integration directly and
> report whether monitoring started.

**What you get:** The visible Serial Monitor opens and keeps running after the
assistant responds. The assistant receives its status, not the live transcript;
use the capture prompt above when you want the assistant to analyze output.
Opening the port can reset some boards. See
[live monitor behavior](AI_ASSISTANTS.md#watch-live-output-in-vs-code).

When you want to free that port for another program:

> Stop Serial Monitor on [port] and tell me whether it was stopped or was already
> not running.

**What you get:** VS Code releases its monitor on that port. The stop request also
works if you have unplugged the board. The panel stays open, and other programs
using the port are unaffected.

## Understand why my ESP32 fails during startup

Select an ESP32 board or profile in Arduino Home and use its native USB Serial/JTAG
port (VID `303A`, PID `1001`). The running firmware must print serial text. Replace
`[port]` with that detected port and `115200` with the firmware's baud rate. Wait
for other Arduino operations to finish; this action restarts the running firmware.

> Restart the firmware for my current sketch on [port] and capture startup output
> at 115200 baud for 30 seconds, with a 16384-byte limit. Analyze initialization
> messages and errors, show the relevant lines, and explain whether startup appears
> successful. Report any uncertain reset or missing output, and do not repeat the reset.

**What you get:** One reset attempt after the serial connection is listening,
with startup lines visible in **AI Serial Capture**, followed by captured text
and analysis. You can press **Stop capture** to finish collecting early. The result reports the reset-signal
outcome, any reconnection, why capture stopped, and possible missing messages.
Successful signal delivery or an empty log does not establish successful startup.
It does not rebuild or upload firmware. Serial Monitor remains stopped afterward.
See [reset and capture limitations](AI_ASSISTANTS.md#restart-firmware-and-inspect-startup).

## Restart my ESP32 and keep watching its output

Use a supported native ESP32 USB Serial/JTAG port as described above, with
Microsoft's Serial Monitor extension installed and enabled. Replace `[port]`
and `115200` with the detected port and firmware baud rate. Select the ESP32 board
or profile in Arduino Home and wait for other Arduino operations to finish.

> Restart the board for my current sketch on [port] once and capture its startup
> output at 115200 baud for 5 seconds, with a 16384-byte limit. If that succeeds,
> open Serial Monitor on the same port and baud rate and leave it running in
> VS Code. Show me the captured startup messages and report whether monitoring
> started. If either step fails, explain the problem and stop. Do not repeat the
> reset or use computer control.

**What you get:** Startup capture followed by the visible live monitor, using only
the integration. The capture connection closes before the monitor opens. Captured
startup text appears in **AI Serial Capture** and the assistant's response, not in the monitor pane, and
messages during the handoff can be missed. Starting the monitor can itself reset
some boards. A successful reset signal does not prove that firmware initialized.

## Locate an ESP32 crash in my code

Keep the unchanged successful AI compilation that matches the firmware producing
the crash, including its ELF file and source. Do not rebuild before decoding an
earlier crash. The ESP32 decoding toolchain must already be installed.
If the assistant uploaded the firmware, keep the compilation identified by that
upload result and confirm the crash came from that firmware.

Replace `[paste crash log here]` with the actual crash section, up to 8 KiB of text,
including its backtrace or exception program-counter lines.

> My ESP32 crashed while running the firmware built from my current sketch. Decode
> this log against its matching build, show the functions and source locations
> involved, and explain what the resolved frames suggest I should investigate:
> [paste crash log here]

**What you get:** Decoded functions, files, and line numbers where available, with
unresolved addresses identified. Missing or stale builds are reported. The decoded
frames provide evidence for investigation, not a guarantee of the underlying cause.

If the firmware used a named profile, add "using the [profile name] profile" and
replace it with that exact existing name. You can also capture the crash using the
serial prompt above, then ask for decoding before making changes or rebuilding.

For setup, supported tools, and detailed limitations, see the
[AI assistant guide](AI_ASSISTANTS.md).
