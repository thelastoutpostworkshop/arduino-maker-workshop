# MCP expansion TODO

Track the planned additions to the Arduino Maker Workshop AI bridge.
Complete each step with tests, user documentation, and a separate commit.

## Progress

- [ ] 9. Board-platform discovery and installation (implemented; AI-client validation pending)
- [ ] 10. Serial command and response
- [ ] 11. Read installed examples
- [ ] 12. Per-request compile verbosity
- [ ] 13. End-to-end development loop validation

Board-platform AI-client validation is pending. Per-request compile verbosity can
be implemented independently. New tool names below are proposed until implemented.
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

## Manual regression checks

### Prompt guide

- [ ] Verify the rewritten goal-based prompts in an AI client, including serial capture on physical hardware.

### Better compile results

- [ ] Verify search, auto-scroll, and closing/reopening the output view after older entries are removed during a long verbose compilation through an AI client.

### Firmware upload

- [ ] Verify an explicitly named profile and port differing from Home/profile defaults in an AI client; confirm progress, build identity, and unchanged selections.
- [ ] Verify stale source/artifact and target-mismatch rejection, an unavailable port, an upload failure, and cancellation in an AI client. Check Serial Monitor reuse and that interrupted uploads are not automatically retried.

### Persistent Serial Monitor controls

- [ ] Verify start, stop, and restart-then-watch prompts with physical hardware in an AI client; confirm that Serial Monitor opens visibly, remains running after the response, uses the requested baud rate, and requires no computer-control skill.
- [ ] Verify busy ports, missing Serial Monitor extension, cancellation, delayed completion, client disconnect, device removal, and Serial Monitor reuse with an AI client. Confirm that failures do not cause reset replay or another port to be stopped.

### Live AI Serial Capture panel

- [ ] In an AI client, capture while using the board's touchscreen, watch the live preview, press Stop capture, and confirm the assistant analyzes the collected text with `user_stop`. Repeat after a supported ESP32 restart; verify no reset replay and correct final reset details.
- [ ] Verify duration and output limits, silent firmware, split/incomplete lines, redaction, cancellation, client disconnect, device removal and reconnection, and Serial Monitor reuse. Confirm panel status matches the assistant result when context changes at completion.
- [ ] Verify closing the panel leaves capture running, a new capture replaces the previous in-memory result, reload clears retained data, and Copy/Save become available only after completion. Check the chosen save file contains the displayed final output.

### Build profile creation, duplication, and selection

- [ ] Verify the creation prompt in an AI client, inspect the generated YAML and unchanged selections, and successfully compile the new profile.
- [ ] Verify creation from an existing profile, including profile-cache libraries and dependency index URLs; confirm saved pins match actual compilation usage.
- [ ] Verify duplication in an AI client, including explicit port, programmer, build properties, unpinned dependencies, comments, and unchanged source/default/Home selections; compile the copy separately.
- [ ] Verify direct selection and duplicate-then-select prompts in an AI client; confirm Home/status and subsequent unqualified requests use the new active profile while YAML defaults and profile contents stay unchanged. Verify repeated selection reports no change.
- [ ] Verify selection rejection for unknown/reserved names, disabled profiles, unsaved or concurrently changed configuration, busy operations, and cancellation in an AI client; confirm the previous selection remains intact.
- [ ] Verify duplicate-name, dirty/concurrent configuration, incomplete/local dependency, failed/canceled compile, and output-limit rejection in an AI client; confirm no destination is saved.
