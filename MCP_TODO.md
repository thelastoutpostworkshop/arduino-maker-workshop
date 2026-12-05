# MCP expansion TODO

Track the planned additions to the Arduino Maker Workshop AI bridge.
Complete each step with tests, user documentation, and a separate commit.

## Progress

- [x] 1. Project context and dependencies (completed)
- [x] 2. Board and library discovery (completed)
- [x] 3. Better compile results (completed)
- [x] 4. ESP32 crash decoding (completed)
- [x] 5. Library installation (completed)
- [x] 6. Firmware upload (completed; hardware validation confirmed by the user)
- [x] 7. Serial capture (completed)
- [x] 7a. Firmware restart and startup capture (completed)
- [x] 7b. Persistent Serial Monitor controls (completed)
- [x] 7c. Live AI Serial Capture panel (completed)
- [ ] 8. Build profile creation, duplication, and selection (implemented; AI-client validation pending)
- [ ] 9. Board-platform discovery and installation (implemented; AI-client validation pending)
- [ ] 10. Serial command and response
- [ ] 11. Read installed examples
- [ ] 12. Per-request compile verbosity
- [ ] 13. End-to-end development loop validation

Finish the remaining profile and board-platform AI-client checks.
Per-request compile verbosity is a smaller
improvement that can be implemented earlier. Serial command and response builds on
validated upload and capture workflows. New tool names below are proposed until implemented.
The baseline development loop (step 13) can now be validated with the existing
upload and capture tools.

## Requirements for every step

- Keep changes scoped to the AI bridge and the extension services it needs.
- Do not introduce additional extension approval dialogs.
- Preserve workspace trust, explicit sketch targeting, cancellation, and operation concurrency checks.
- Keep tool inputs validated and results structured, bounded, and redacted.
- Keep existing MCP tools and manual extension workflows working.
- Leave the AI client's own tool approval preferences unchanged.
- Update the tool list and limitations in [AI_ASSISTANTS.md](AI_ASSISTANTS.md) and the relevant [user prompts](AI_PROMPTS.md) whenever an MCP tool is added, changed, or removed.
- Organize `AI_PROMPTS.md` around meaningful user goals, covering every available tool through natural workflows with copyable prompts and expected results. State any values to replace and prerequisites; keep future tools out of the user guides until implemented.
- Use these prompts for manual checks in an AI client and keep regression-only variants in this roadmap. Track manual checks separately from automated tests and leave them pending until actually performed.

## Prompt guide reorganization

- [x] Move prompt examples from `AI_ASSISTANTS.md` into `AI_PROMPTS.md`, rewritten around user goals with prerequisites and expected outcomes.
- [x] Link the new guide from `AI_ASSISTANTS.md` and `README.md`, and update contributor instructions and roadmap references.
- [ ] Verify the rewritten goal-based prompts in an AI client, including serial capture on physical hardware. Earlier completed manual checks below refer to the prompts used at that time; they do not validate the rewritten guide.

## 1. Project context and dependencies

- [x] Extend `get_project_context` with available profiles and their declared dependencies.
- [x] Add `list_dependencies` for installed core/library versions and comparison with the selected profile's requirements.
- [x] Distinguish declared requirements, installed packages, and dependencies resolved by a build.
- [x] Test missing dependencies, version differences, and projects with and without profiles.
- [x] Update `AI_ASSISTANTS.md`.
- [x] Provide prompt examples with expected results for project context and dependency inspection (now in `AI_PROMPTS.md`).
- [x] Verify the project context and dependency prompts in an AI client (confirmed by the user).
- [x] Commit this step (`e016af2`).

Suggested commit: `Expose MCP profiles and dependencies`

## 2. Board and library discovery

- [x] Add `get_board_details` with valid board options and defaults.
- [x] Add `search_libraries` with bounded search results and available versions.
- [x] Add `list_examples` for the selected board and installed libraries.
- [x] Test profile-specific boards, empty results, invalid inputs, and result limits.
- [x] Add prompt examples with expected results (now in `AI_PROMPTS.md`) and update `AI_ASSISTANTS.md`.
- [x] Verify the board details, library search, and example prompts in an AI client (confirmed by the user).
- [x] Commit this step (`01ff544`).

Suggested commit: `Add MCP board and library discovery`

## 3. Better compile results

- [x] Extend `compile_sketch` results with structured errors and warnings, including source locations when available.
- [x] Include flash/RAM usage and build artifact paths when available.
- [x] Include libraries and board platforms reported by the compilation, with available versions and installation paths.
- [x] Include the known Arduino CLI version with each compile result.
- [x] Preserve existing logs and report when structured details are unavailable.
- [x] Keep compilation, upload, and installation output live after long logs by retaining recent entries in a bounded output view; test continued output, retained history, and view restoration separately from bounded assistant results (447 AI tests, typecheck, lint, and extension/bridge builds pass; lint retains 52 existing warnings).
- [x] Verify continued live output during long compilation and upload through an AI client (confirmed by the user).
- [ ] Verify search, auto-scroll, and closing/reopening the output view after older entries are removed during a long verbose compilation through an AI client.
- [x] Test successful and failed builds, different output formats, truncation, and stale artifacts (256 AI bridge tests passing).
- [x] Update the compilation prompts and expected results (now in `AI_PROMPTS.md`), including unavailable details and artifact freshness limits in `AI_ASSISTANTS.md`.
- [x] Test used dependencies across output formats, missing versions, profile installation paths, failed builds, and truncation; update the dependency prompt and limitations.
- [x] Verify the compilation prompts in an AI client, including memory usage, source locations on a failed build, and clean-build artifact paths (confirmed by the user).
- [x] Verify the used-dependencies prompt in an AI client against Arduino CLI Output, including a verbose profile build, unavailable details without verbose output, and the CLI version (confirmed by the user).
- [x] Commit this step (`0b67849`, `a71fafc`).

Suggested commit: `Return richer MCP compile results`

## 4. ESP32 crash decoding

- [x] Extract the existing decoder from the webview handler into a reusable service.
- [x] Add `decode_esp32_backtrace` using the specified sketch/profile and matching ELF build.
- [x] Return decoded functions, files, and line numbers.
- [x] Test missing or mismatched builds, unsupported targets, invalid logs, cancellation, standard/profile toolchains, and the shared webview service (303 AI bridge tests passing).
- [x] Add crash decoding prompts with prerequisites and expected results (now in `AI_PROMPTS.md`), and update `AI_ASSISTANTS.md`.
- [x] Verify crash decoding prompts in an AI client against a matching ESP32 firmware build, including profile selection and unavailable or stale builds (confirmed by the user).
- [x] Verify the existing webview decoder still works in VS Code (confirmed by the user).
- [x] Commit this step (`47ade45`).

Suggested commit: `Expose ESP32 backtrace decoding through MCP`

## 5. Library installation

- [x] Add `install_library` with explicit indexed library and exact version inputs.
- [x] Respect profile dependency declarations and clearly report the shared user-library scope; leave profile declarations and isolated caches unchanged.
- [x] Return installation progress and a structured result, including observed partial changes; refresh library caches and Library Manager inventory.
- [x] Test already-installed versions, version replacement, profile behavior, download failures, cancellation, concurrency, and bounded results (341 AI bridge tests passing).
- [x] Document installation prompts, prerequisites, and expected results (user prompts now in `AI_PROMPTS.md`, reference details in `AI_ASSISTANTS.md`).
- [x] Verify installation, repeat installation, explicit-profile, and profile-conflict prompts in an AI client; check progress, Library Manager refresh, and cancellation (confirmed by the user).
- [x] Commit this step (`ed8de18`, with manager regression fix `ce36685`).

Suggested commit: `Add MCP library installation`

## 6. Firmware upload

- [x] Add `upload_sketch` with explicit sketch, profile where applicable, and a detected local serial port. Keep programmer, OTA/network, authenticated, and arbitrary-binary uploads outside this tool's initial scope.
- [x] Require a successful current AI build matching the requested target and Arduino CLI; verify source and artifact hashes and reject missing, changed, or mismatched builds without compiling automatically. Compare source hashes before and after compilation before recording upload provenance.
- [x] Return the uploaded build/artifact identity and explicit target in the structured result so subsequent runtime checks can correlate firmware telemetry; distinguish a successful upload record from proof of the firmware currently running.
- [x] Coordinate with compilation and serial operations; return progress and structured results.
- [x] Run automated tests for stale builds, changed artifacts, target/toolchain mismatches, unavailable ports, unsupported upload modes, upload failures, cancellation, concurrency, bounded logs, and port release (441 AI tests, typecheck, lint, and extension/bridge builds pass; lint retains 52 existing warnings). Windows process-tree tests required execution outside the sandbox because sandboxed `taskkill` was denied access.
- [x] Exclude recognized ESP32 `*_flashed.bin` reference copies from build verification without ignoring changes to original firmware; test first and repeat uploads, genuine artifact changes, and clear reporting when verification fails after Arduino CLI succeeds (454 AI tests, typecheck, lint, and extension/bridge builds pass; lint retains 52 existing warnings). A read-only check of the user's affected build now passes with the original build identity.
- [x] Add an upload prompt in `AI_PROMPTS.md` with explicit sketch/profile/port, prerequisites, and expected results; use it for the hardware validation below.
- [x] Update `AI_ASSISTANTS.md` and `README.md` with upload behavior and limitations, including build identity, monitor handling, and partial writes after interruption.
- [x] Verify the basic compile-then-upload prompt with a physical board in an AI client (compile and upload succeeded, confirmed by the user).
- [x] Repeat the ESP32 upload in an AI client after the reference-copy fix; confirm a successful result and matching submitted build identity (confirmed by the user: ESP32-S3 on `COM8`, profile `avi-player`, ESP32 3.3.12, GFX 1.6.9; compilation and upload returned `success`, firmware verification and reset completed, and `COM8` was rediscovered; neither the COM error nor `STALE_BUILD` recurred).
- [x] Commit the implementation (`26ef425`).

Additional manual upload regression checks:

- [ ] Verify an explicitly named profile and port differing from Home/profile defaults in an AI client; confirm progress, build identity, and unchanged selections.
- [ ] Verify stale source/artifact and target-mismatch rejection, an unavailable port, an upload failure, and cancellation in an AI client. Check Serial Monitor reuse and that interrupted uploads are not automatically retried.

Suggested commit: `Add MCP firmware upload`

## 7. Serial capture

- [x] Add `capture_serial_output` with explicit port, baud rate, duration, and output limits.
- [x] Coordinate port ownership with uploads and the existing Serial Monitor.
- [x] Return captured output with timing and truncation information.
- [x] Release resources on completion, cancellation, client disconnect, and device removal.
- [x] Add serial capture prompts with explicit port/baud/duration/output limits, prerequisites, and expected results (user workflow now in `AI_PROMPTS.md`).
- [x] Run automated capture limit, input validation, port coordination, and lifecycle tests (386 AI tests, typecheck, lint, and extension build pass).
- [x] Verify serial capture and AI analysis while operating the board's touchscreen; the user confirmed that the capture-and-analysis workflow worked successfully.
- [x] Verify a 30-second capture with a 1024-byte output limit to check truncation. Check cancellation, client disconnect, device removal, and Serial Monitor reuse after capture (user confirmed all checks passed).
- [x] Update `AI_ASSISTANTS.md` with capture behavior and limitations.
- [x] Commit this step (`4987e72`).

Suggested commit: `Add bounded MCP serial capture`

## 7a. Firmware restart and startup capture

Let an assistant restart the running firmware and inspect its startup messages.
Initial support targets native ESP32 USB Serial/JTAG ports (VID 303A, PID 1001).

- [x] Add `reset_and_capture_serial` with explicit sketch, port, baud rate, duration, and output limit; require the selected ESP32 target and supported detected USB interface.
- [x] Reuse the installed Arduino pluggable serial monitor, confirm port readiness with an active reader before one reset pulse, and keep ordinary capture behavior unchanged.
- [x] Bound setup, capture, reconnect, control responses, and cleanup; coordinate port ownership with uploads, package operations, and Serial Monitor.
- [x] Reconnect only at the original port with matching available identity; never migrate to another port or automatically repeat a reset. Attempt to release reset control signals during cancellation and cleanup, reporting uncertainty when release cannot be confirmed.
- [x] Return captured text, reset-signal outcome, readiness timing and reconnection details, stop reason, truncation, and known startup gaps without claiming firmware initialization or identity from reset success alone.
- [x] Run automated protocol, readiness, reset-once, cancellation, reconnect, identity, redaction, output-limit, target, packaging, and lifecycle checks (493 AI tests passed; extension/bridge build and typechecking passed).
- [x] Update `AI_ASSISTANTS.md`, `AI_PROMPTS.md`, and `README.md` with implemented support, prerequisites, and expected outcomes.
- [x] Verify the restart-and-startup prompt with the physical ESP32 in an AI client; the user confirmed that firmware restart, startup capture, and analysis worked successfully.
- [x] Verify cancellation during reset/capture, silent firmware, output limits, disconnection and USB reconnection, unsupported adapters, and changed-device rejection in an AI client; confirm no repeated reset and that Serial Monitor can reopen (user confirmed all checks passed).
- [x] Commit the implementation (`338fa61`).

Suggested commit: `Add ESP32 reset and startup capture`

## 7b. Persistent Serial Monitor controls

Let an assistant open or stop VS Code's visible Serial Monitor through MCP,
including opening it after a successful ESP32 restart and startup capture.

- [x] Add `start_serial_monitor` with explicit sketch, detected local serial port, and baud rate, plus `stop_serial_monitor` with explicit sketch and local serial port. Allow stopping after device removal without a new port discovery command.
- [x] Reuse the installed Microsoft Serial Monitor API to open/focus the monitor with fixed 8-N-1 settings and stop only the requested port, without computer control, automatic installation, serial writes, or changes to Arduino Home selections.
- [x] Keep monitoring after a successful start request and client disconnect; return structured monitor state without claiming access to the live transcript.
- [x] Preserve trust, context, and shared operation guards; bound request waiting, report pending noncancelable API calls honestly, clean up late canceled starts, and hold operation locks until unresolved calls and cleanup settle.
- [x] Support reset-and-watch by composing successful `reset_and_capture_serial` with `start_serial_monitor` only after capture releases the port. Never retry reset automatically; describe the gap and separate captured startup text from the monitor pane.
- [x] Run automated input, routing, packaging, lifecycle, port coordination, missing-extension, failure, cancellation, context-change, and late-completion checks (517 AI tests passed; extension/bridge build, typechecking, and lint passed with 52 existing warnings).
- [x] Update the tool reference, limitations, goal-based prompts, and README with direct integration support for visible monitoring.
- [x] Commit the implementation (`960618a`).

Additional manual Serial Monitor regression checks:

- [ ] Verify start, stop, and restart-then-watch prompts with physical hardware in an AI client; confirm that Serial Monitor opens visibly, remains running after the response, uses the requested baud rate, and requires no computer-control skill.
- [ ] Verify busy ports, missing Serial Monitor extension, cancellation, delayed completion, client disconnect, device removal, and Serial Monitor reuse with an AI client. Confirm that failures do not cause reset replay or another port to be stopped.

Suggested commit: `Add MCP Serial Monitor controls`

## 7c. Live AI Serial Capture panel

Let users watch a capture while operating their board, then finish collection
early so the assistant can analyze the messages already received.

- [x] Automatically show a dedicated AI Serial Capture panel for ordinary capture and reset/startup capture, using the existing capture connection and bounded transcript.
- [x] Show redacted complete-line previews, capture settings and status, then the authoritative final bounded transcript, metadata, errors, and reset details where applicable. Keep device text out of MCP progress notifications; assistants receive the transcript at completion.
- [x] Add Stop capture to complete collection early with `success` and `stopReason: user_stop`, retaining collected text for analysis. Preserve cancellation and client-disconnect semantics, existing duration/output limits, port cleanup, and no reset replay.
- [x] Retain only the latest capture in memory until the next capture or VS Code reload. Closing the panel does not stop capture. Offer Copy and user-directed Save for finished output only.
- [x] Document the panel, Stop versus Cancel, retained output, and a touchscreen capture-and-analysis workflow in the user guides; no additional MCP tool is needed.
- [x] Run automated panel, completion observer, preview redaction/bounds, stop, cancellation, lifecycle, and export tests (631 AI tests, including 95 CLI integration tests). Typecheck and extension build pass; lint reports no errors and 52 existing warnings. Check active and completed panel layouts at wide and narrow widths.
- [x] Commit the implementation (`deeab96`).

Additional manual capture panel regression checks:

- [ ] In an AI client, capture while using the board's touchscreen, watch the live preview, press Stop capture, and confirm the assistant analyzes the collected text with `user_stop`. Repeat after a supported ESP32 restart; verify no reset replay and correct final reset details.
- [ ] Verify duration and output limits, silent firmware, split/incomplete lines, redaction, cancellation, client disconnect, device removal and reconnection, and Serial Monitor reuse. Confirm panel status matches the assistant result when context changes at completion.
- [ ] Verify closing the panel leaves capture running, a new capture replaces the previous in-memory result, reload clears retained data, and Copy/Save become available only after completion. Check the chosen save file contains the displayed final output.

Suggested commit: `Show live AI serial capture with user stop`

## 8. Build profile creation, duplication, and selection

Let an assistant save a working board configuration and its resolved dependency
versions as a named profile, duplicate an existing profile without compiling,
and explicitly select the profile to use in Arduino Home.

- [x] Add `create_build_profile` with explicit sketch, source profile where applicable, and new destination profile name.
- [x] Add `duplicate_build_profile` with explicit sketch, source profile, and destination name; preserve the source's declared settings without compiling or claiming resolved dependency versions.
- [x] Add `select_build_profile` with explicit sketch and an existing exact named profile; persist the active selection and refresh Home/status without changing YAML defaults or profile contents. The selection backend uses saved local configuration without CLI, upload, reset, or serial operations. Report the previous/new selection and whether a change was needed.
- [x] Reuse the CLI `--dump-profile --json` workflow; produce the profile from a successful current compilation with unchanged inputs, rather than the installed-package inventory. Complete omitted pins only from that compilation's confirmed dependency metadata and corroborated index URLs; missing platform URLs may be verified against configured, locally cached indexes containing the exact used platform version.
- [x] Validate the generated board options and dependency versions; reject incomplete or conflicting evidence, local/unversioned dependencies, custom build-property overrides, and debug optimization. Do not claim modified-library verification or identical binaries.
- [x] Creation and duplication preserve unrelated YAML, existing profiles, default profile, and the selection in Home. Reject existing destination names and unsaved or concurrently changed configuration; creation does not implicitly copy UI port or programmer settings.
- [x] Return the created profile, configuration path, and dependency summary; refresh the profiles UI and require a new assistant compilation before upload.
- [x] Run automated tests for standard and profile builds, exact dependency versions, incomplete metadata, failed or canceled builds, duplicate names, configuration changes, cached-index evidence, and unchanged selections (579 AI tests passed; typechecking and extension/bridge builds passed; lint retained 52 existing warnings).
- [x] Validate export compatibility with installed Arduino CLI 1.6.0 using a disposable ESP32-S3 sketch with bundled Wire, ESP32 3.3.12, and actual configured cached-index evidence; no upload or user sketch changes.
- [x] Add creation and duplication prompts to `AI_PROMPTS.md` with names to replace, prerequisites, and expected results; update the tool reference and limitations in `AI_ASSISTANTS.md`.
- [x] Add active-profile selection and duplicate-then-select prompts; explain persistent active selection versus per-request targeting and the YAML default.
- [x] Run automated selection tests for active/no-op results, unchanged defaults and other settings, Home/status refresh, unknown/reserved names, disabled profiles, unsaved or stale configuration, cancellation, and operation locks (603 AI tests passed; typechecking and extension/bridge builds passed; lint retained 52 existing warnings).
- [ ] Verify the creation prompt in an AI client, inspect the generated YAML and unchanged selections, and successfully compile the new profile.
- [ ] Verify creation from an existing profile, including profile-cache libraries and dependency index URLs; confirm saved pins match actual compilation usage.
- [x] Verify basic profile duplication in an AI client (user confirmed it worked).
- [ ] Verify duplication in an AI client, including explicit port, programmer, build properties, unpinned dependencies, comments, and unchanged source/default/Home selections; compile the copy separately.
- [ ] Verify direct selection and duplicate-then-select prompts in an AI client; confirm Home/status and subsequent unqualified requests use the new active profile while YAML defaults and profile contents stay unchanged. Verify repeated selection reports no change.
- [ ] Verify selection rejection for unknown/reserved names, disabled profiles, unsaved or concurrently changed configuration, busy operations, and cancellation in an AI client; confirm the previous selection remains intact.
- [ ] Verify duplicate-name, dirty/concurrent configuration, incomplete/local dependency, failed/canceled compile, and output-limit rejection in an AI client; confirm no destination is saved.
- [ ] Commit this step.

Suggested commit: `Add MCP active profile selection`

## 9. Board-platform discovery and installation

Let an assistant find and install missing board packages, complementing indexed
library installation and enabling board details and examples.

- [x] Add `search_platforms` with bounded results containing exact platform identifiers and available versions from configured package indexes.
- [x] Add `install_platform` with explicit sketch, profile where applicable, indexed platform identifier, and exact version. Initially use configured indexes only; do not accept arbitrary URLs, paths, or CLI options.
- [x] Respect selected profile declarations and pinned versions; distinguish shared platform installations from isolated profile caches and leave profile declarations and board selections unchanged.
- [x] Reuse core discovery/installation services with assistant validation, progress, cancellation, and operation coordination. Report already-installed versions, failures, and observed partial changes; refresh board/core caches and manager inventory.
- [x] Run automated tests for bounded search, unavailable versions, missing indexes, repeat installation, profile conflicts, download failures, cancellation, concurrency, and cache refresh (648 AI tests passed, including 97 CLI integration tests).
- [x] Add platform search and installation prompts to `AI_PROMPTS.md` with exact identifier/version substitutions, prerequisites, shared installation scope, and expected results; update the tool reference and limitations in `AI_ASSISTANTS.md`.
- [ ] Verify both tools in an AI client with the prompts in `AI_PROMPTS.md`, including search before choosing a board, installation, repeat installation, and a profile conflict. Check Boards Manager refresh and request board details and examples after selecting a board from the installed platform.
- [x] Commit the implementation.

Suggested commit: `Add MCP board-platform discovery and installation`

## 10. Serial command and response

Let an assistant query firmware that implements serial commands and collect a
bounded response, enabling active diagnosis and later hardware self-tests.

- [x] Confirm baseline hardware validation for upload and capture before implementing `serial_exchange` (steps 6 and 7).
- [ ] Reuse the reset-and-capture transport's port-open/readiness reporting for command exchange; the ordinary CLI capture transport does not provide a readiness event.
- [ ] Add `serial_exchange` with explicit sketch, port, baud rate, command text, line ending, bounded startup/response timeouts, and input/output byte limits.
- [ ] Send the requested command once; never replay it automatically after failure, cancellation, or reconnection. Coordinate port ownership with uploads and Serial Monitor and release resources on every exit path.
- [ ] Return the response, timing, stop reason, truncation, and write outcome, distinguishing bytes handed to the transport from firmware acknowledgement. Report possible partial writes without claiming the command was processed.
- [ ] Run automated tests for readiness failure, framing, partial writes, silent firmware, timeouts, output limits, cancellation, disconnect, device removal, concurrency, and no replay.
- [ ] Add a command-and-response prompt to `AI_PROMPTS.md` with explicit port/baud/command substitutions, firmware prerequisites, and expected results; update the tool reference and port-opening/reset limitations in `AI_ASSISTANTS.md`.
- [ ] Verify the prompt on physical hardware with a known command protocol in an AI client; check timeout, cancellation, device removal, and port reuse without duplicated commands.
- [ ] Extend the development-loop scenario from step 13 with a command-triggered self-test; verify response correlation and that an interrupted command is not automatically replayed.
- [ ] Commit this step.

Suggested commit: `Add bounded MCP serial command exchange`

## 11. Read installed examples

Give assistants without local filesystem access the actual example code shipped
with an installed library or board platform, beyond the paths from `list_examples`.

- [ ] Add `read_example` for examples discovered by `list_examples`, with explicit sketch, profile where applicable, example identity, and bounded file/range selection.
- [ ] Revalidate the discovered example against current installations; constrain reads to its canonical directory and reject arbitrary paths, traversal, and symlinks escaping that directory.
- [ ] Return text with relative filenames, line numbers, library/platform provenance, and explicit truncation or continuation information. Bound file counts and bytes and report unsupported or binary files.
- [ ] Keep reads free of project changes, copying, compilation, installation, and hardware access; apply the bridge's existing redaction rules.
- [ ] Run automated tests for multi-file examples, duplicate names, removed or changed installations, traversal, escaping symlinks, binary/oversized files, range limits, and redaction.
- [ ] Add a discover-then-read prompt to `AI_PROMPTS.md` with installed-example prerequisites and expected source/provenance results; update the tool reference and limitations in `AI_ASSISTANTS.md`.
- [ ] Verify the prompt in an AI client for board and library examples; compare returned source with installed files and exercise bounded reads.
- [ ] Commit this step.

Suggested commit: `Expose installed example source through MCP`

## 12. Per-request compile verbosity

Let an assistant request dependency details for one compilation without requiring
the user to change the VS Code Verbose Compile setting first.

- [ ] Add an optional boolean `verbose` input to `compile_sketch`; when omitted, retain the current VS Code setting, and when supplied, apply it only to that request.
- [ ] Preserve output limits, redaction, progress, cancellation, and build identity semantics; expose the effective verbosity and continue reporting missing or partial dependency details honestly.
- [ ] Run automated tests for omitted/true/false values, invalid inputs, unchanged user settings, dependency reporting, and bounded verbose output.
- [ ] Update compilation prompts and prerequisites in `AI_PROMPTS.md` so assistants can request used-dependency details without a manual setting change; update the compile behavior and limitations in `AI_ASSISTANTS.md`.
- [ ] Verify verbose and non-verbose requests in an AI client with the saved setting in the opposite state; compare dependency results with Arduino CLI Output and confirm the setting stays unchanged.
- [ ] Commit this step.

Suggested commit: `Allow per-request MCP compile verbosity`

## 13. End-to-end development loop validation

Validate an assistant-driven cycle of source edits, compilation, upload, serial
capture, diagnosis, and bounded retries on a physical microcontroller. The AI client
uses its own editor/filesystem tools for source changes and orchestrates individual
bridge tools. This milestone does not require a new all-in-one MCP tool.

- [x] Confirm baseline firmware upload and serial capture hardware validation (steps 6 and 7).
- [ ] Define the sketch, profile where applicable, port, baud rate, expected test results, maximum attempts, and time/output limits before the loop starts. Keep the target fixed and stop if its identity becomes ambiguous.
- [ ] Provide a minimal validation sketch that emits a per-build identifier, a firmware-ready marker, and named PASS/FAIL results. Correlate its identifier with the compiled/uploaded artifact and repeat complete result batches so capture can observe them after upload or a port-opening reset. Command-driven tests follow in step 10.
- [ ] Distinguish firmware readiness from transport readiness. Treat absent readiness, incomplete or truncated results, and stale or mismatched build identifiers as inconclusive; a successful compile/upload or silent capture cannot establish runtime success.
- [ ] Exercise deliberate bounded revisions: edit and save source, compile, upload only the successful current build, capture matching firmware results, evaluate the declared criteria, and revise only when the evidence supports a software fix.
- [ ] Stop on success, exhausted attempts, cancellation, device removal, changed target, or a problem requiring physical intervention. Do not automatically restart the loop or replay an interrupted upload/serial command after reconnection.
- [ ] Decode ESP32 crashes with the matching ELF before editing or recompiling replaces it; retain the decoded evidence for the next revision.
- [ ] Report each attempt's source changes, build/upload outcome, firmware identity, observed test results, and final stop reason. Distinguish firmware-reported behavior from physical effects requiring sensors or human observation.
- [ ] Run automated integration tests with controlled build/upload/serial fixtures for success, compile failure, stale artifacts, delayed readiness, mismatched or incomplete telemetry, timeouts, cancellation, and port release. Keep these tests separate from AI-client and hardware validation.
- [ ] Once the prerequisites are implemented, add a copyable development-loop prompt to `AI_PROMPTS.md` with target substitutions, required source-edit access, firmware telemetry prerequisites, retry limits, and expected iteration report; update supported behavior and limitations in `AI_ASSISTANTS.md`.
- [ ] Verify the prompt in an AI client on physical hardware: start with a known fixable software fault, observe a revision and successful matching-build self-test, and check the attempt-limit and disconnect stop cases. Record the board, profile, port/baud, observed evidence, and stop reasons.
- [ ] Verify an ESP32 crash iteration in an AI client with matching firmware and ELF, confirming decoding happens before a rebuild.
- [ ] Commit this step.

Suggested commit: `Validate iterative microcontroller development through MCP`
