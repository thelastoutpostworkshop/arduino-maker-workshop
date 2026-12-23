# MCP verification

## Profile context

### Automated checks

- [x] Request a third profile through the packaged bridge with different
  YAML and Arduino Home selections. Check the names, summary flags, board,
  unchanged settings and the target of a subsequent unqualified request.
- [x] Cover Home following the default, no saved selection, missing names
  and retention of all three profiles when summaries are truncated.

### Manual checks with an AI client

- [ ] Try the [profile inspection prompt](AI_PROMPTS.md#check-another-build-profile-without-changing-my-usual-setup)
  with three different profiles. Compare the reported names with YAML,
  Arduino Home and the requested build. Confirm Home stays unchanged.
- [ ] With Home following the default, inspect another profile. Confirm
  the active name matches the YAML default and the next request without
  an explicit name uses it.

## Existing profile edits and firmware path removal

### Automated checks

- [x] Verify the preview and update schemas, authenticated IPC and packaged
  bridge. Reject unsafe options, raw compiler commands and unreviewed edits.
- [x] Verify full board configurations, exact package versions and indexed
  library pins. Reject incomplete, incompatible or changed metadata.
- [x] Exercise atomic saves, YAML formatting and comment preservation,
  credential filtering, stale previews, unsaved edits and profile isolation.
- [x] Test profile refresh, build invalidation, the path removal checkbox,
  conflicting text drafts and board option loading in Profiles Manager.
- [x] Exercise path mapping on manual and MCP compiles, existing flags,
  cancellation and unsupported toolchains.

### Local Arduino CLI checks

- [x] Preview and apply PSRAM, CPU frequency, partition, default profile,
  macro and path changes on a temporary ESP32-S3 profile using 3.3.12.
  Check the No OTA label, comments and explicit Home selection.
- [x] Compile in a directory with spaces and check that the generated binary
  contains a remapped sketch filename, keeps existing definitions and omits
  the local user directory. Check the ELF for remaining metadata paths.

### Manual checks with an AI client

- [ ] Try the [profile prompts](AI_PROMPTS.md#review-and-change-an-existing-build-profile)
  on a saved sketch. Compare the preview and saved diff. Confirm selection,
  status bar, default profile, version pins and flags in Profiles Manager.
- [ ] Change a comment between preview and apply. Confirm the client reports
  a stale preview and preserves the external change.
- [ ] Try the [path removal prompts](AI_PROMPTS.md#check-for-local-paths-before-sharing-firmware).
  Compare a clean assistant build with a manual one. Inspect loadable paths
  separately from debug strings and verify that another profile is unaffected.

## Event-based serial capture

### Automated checks

- [x] Validate both capture modes over MCP and IPC. Cover ordinary and ESP32
  reset capture with simulated monitors, split input, redaction, output
  rollover, multiple events, timeout, cancellation and reconnect races.
- [x] Check the capture panel's event limits, final status and bounded output.

### Manual checks with an AI client and hardware

- [ ] Try [waiting for messages](AI_PROMPTS.md#wait-for-a-startup-or-end-of-run-message)
  on a real board. Match an event after three minutes of output and confirm
  earlier lines roll out of the buffer. Check a missing message and user stop.
- [ ] On a supported ESP32 native USB port, confirm one reset, the matched
  startup line, any gaps, and the final panel transcript.

## ESP32 firmware analysis

### Automated checks

- [x] Exercise raw symbols, assembly labels, missing symbols, rankings, path
  indicators, linker maps, unavailable details and size comparisons on
  synthetic Xtensa and RISC-V builds.
- [x] Reject stale or mismatched builds and unsafe artifact paths. Verify
  cancellation, bounded output and history isolation.

### Local Arduino CLI checks

- [x] Compile a temporary ESP32 Xtensa sketch with Wire and inspect the real
  ELF and linker map. Check two linked symbols, an absent symbol, a 1024-byte
  static array, path indicators, library attribution and memory estimates.

### Manual checks with an AI client

- [ ] Try [analyzing a build](AI_PROMPTS.md#find-what-is-using-space-in-my-esp32-build)
  with real release and developer profiles. Compare the exact assembly and
  benchmark symbols against the matching toolchain's symbol table.
- [ ] Analyze before and after a change to the same profile. Verify memory
  deltas and ensure inspecting a different profile starts a separate baseline.

## Developer firmware tests

### Automated checks

- [x] Exercise discovery, single tests and suites across the packaged bridge,
  including permissions, exact port selection, mutual exclusion, redaction,
  malformed input, changed firmware, cancellation and no command replay.
- [x] Check complete and interrupted runs, numeric comparisons, matching
  parameters and changed builds with simulated devices.
- [x] Check user-only permission handling and the AI integration settings
  control with the extension harness and Playwright.

### Local Arduino CLI checks

- [x] Compile [the example](examples/FirmwareTests/FirmwareTests.ino) for
  esp32:esp32:esp32 using ArduinoJson 7 without uploading.

### Manual checks with an AI client and hardware

- [ ] On a development board approved for testing, try the
  [firmware prompts](AI_PROMPTS.md#run-tests-on-my-development-board).
  Confirm passive discovery with writes off and rejection of a test request.
- [ ] Enable requests in user settings, run the example's memory check and
  benchmark suite, and verify redacted traffic and results.
- [ ] With an explicitly authorized upload, test a second build and check
  the comparison. Interrupt a run, verify no automatic retry, then turn off
  firmware tests and confirm further writes are blocked.

## Compiler diagnostics and log retrieval

### Automated checks

- [x] Exercise the MCP schema, validation, authenticated routing, and packaged bridge.
- [x] Check long successful and failed builds, compact replies, report quality,
  and genuine line omissions.
- [x] Check redaction, file and severity filters, ordered tails, long command
  pagination, cancellation, sketch isolation, and log replacement.

### Local Arduino CLI checks

- [x] Exercise the live parser and log filters with a temporary ESP32 sketch
  using the installed ESP32 3.3.12 platform. Check a clean compile, a warning
  with warnings enabled, and a deliberate compiler error.

### Manual checks with an AI client

- [ ] Connect a trusted sketch, enable Verbose Compile, and ask for a clean
  compile. Compare reported memory and diagnostics with Arduino CLI Output.
- [ ] Try the [log follow-ups](AI_PROMPTS.md#investigate-a-build-without-compiling-again)
  using a build with warnings and a failed build. Compare the output, including
  a full command and the final 100 lines, without triggering another compile.
- [ ] Confirm a replaced log and a log from a disconnected window are unavailable
  when the client requests the old operation ID.
