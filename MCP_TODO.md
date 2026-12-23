# MCP verification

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
