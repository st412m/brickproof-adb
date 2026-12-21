# Internals

## One process, two transports

`brickproof-adb` with no command serves MCP on stdio; `brickproof-adb serve` on Streamable HTTP. Both hand every JSON-RPC request to the same dispatcher in `src/server.js`. stdout belongs to the protocol in stdio mode, so every log line of every mode goes to stderr.

On start the server removes temporary directories (`brickproof-*` in the system temp directory) that a killed process left behind, and connects the `devices` of the settings and the remembered ones in the background; after that the watcher keeps them connected every `reconnect_interval` seconds. Finding adb only checks that files exist; adb is not called otherwise until a tool needs it, so the server starts and lists its tools without adb.

`manifest.json` describes the Claude Desktop extension: Claude Desktop starts `src/main.js` with its own Node.js, the folders of its form as arguments and the other fields as environment variables. `tools/pack-mcpb.mjs` builds the `.mcpb` from an `npm pack` tarball; `.github/workflows/mcpb.yml` does the same for a release.

## Legacy and modern MCP requests

Both transports accept MCP 2026-07-28 alongside legacy initialize-based clients (2025-06-18, 2025-03-26 and 2024-11-05). A request is modern when params._meta contains io.modelcontextprotocol/protocolVersion, its method is server/discover, or HTTP carries exactly one MCP-Protocol-Version header equal to 2026-07-28 and the method is not initialize. Classification is per request, not per connection. A batch containing a modern metadata/discovery request is refused atomically; the modern HTTP header also refuses a batch without initialize. Other batches retain legacy handling.

Modern validation checks notifications first (no id: ignore without executing), then id type, method type, params/metadata/version shape, HTTP header agreement, supported version, client capabilities and supported method, in that order. HTTP requires one matching version and Mcp-Method header, plus Mcp-Name for tools/call; encoded names require canonical base64 and valid UTF-8. Header mismatch is -32020/400, unsupported revision -32022/400, and unknown methods -32601/404. Invalid tool parameters and unknown tool names use -32602 at HTTP 200; tool failures remain tool results. Stdio uses the same checks without HTTP headers or statuses. Both eras share execution, notes, error redaction and tool logging.

Modern server/discover and tools/list return complete results with server identity, zero TTL and private cache scope; discovery advertises only 2026-07-28. Older revisions still use initialize; 2025-11-25 is not added to that list. There are no subscriptions/listen, x-mcp-header, SSE or structuredContent; GET and DELETE return 405. Cancellation notifications are ignored and closing a connection does not stop an adb action already started. Host/Origin checks remain limited to localhost binds; elsewhere only the token protects the endpoint, unlike the all-connection Origin check required by the [HTTP specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).

## Modules

| Module | Responsibility |
|---|---|
| `main.js` | the program (npm bin, extension entry point): runs `cli.js` |
| `cli.js` | commands, the start lines, `check`, `set`, `get-adb` |
| `config.js` | flags, environment, the settings file and `set`, the settings directories and the Downloads folder per system |
| `token.js` | the HTTP token |
| `http.js` | the HTTP listener: token, Host/Origin, Accept, the 1 MiB body limit, modern/legacy routing and transport statuses |
| `body.js` | reads a request body up to a limit; past it drains within a budget and sends the 413 |
| `stdio.js` | newline-delimited JSON-RPC on stdin/stdout |
| `server.js` | legacy and per-request modern dispatch, metadata/header validation, shared tool execution, masking and error redaction |
| `registry.js` | tool schemas (`tools/list`) and `tools/call` |
| `adb.js` | the one way to run adb, failure texts, device-shell quoting, argument coercion, temp directories |
| `hostpath.js` | the host path check |
| `device.js` | facts read off the device: properties, packages, accounts, roles, sockets, authenticators, the protected set |
| `session.js` | `adb_devices`, `adb_connect`, `adb_pair`, `adb_disconnect`, `adb_shell`, `adb_logcat`; the remembered devices; the pauses of the watcher, in memory |
| `watcher.js` | every `reconnect_interval`: one `adb devices`, then `adb connect` (after `adb disconnect` when offline) for each watched address that is missing; pauses an address left `unauthorized`, never connects a paused one, and ends a pause once adb lists the address as `device`. It never writes `devices.json` and never reads a device key: both stay with `adb_connect`. A round still running makes the next one skip |
| `discover.js` | `adb_devices discover=true`: mDNS through adb, the port 5555 probe |
| `platform-tools.js` | where adb is found; `get-adb` |
| `ui.js` | screenshot, UI dump, tap, swipe, key, text, find-and-tap |
| `image.js` | the image pipeline in a worker thread |
| `files.js` | `adb_install` with bundles, `adb_push`, `adb_pull` |
| `apps.js` | `adb_app`: guards, canary, snapshots, rollback |

Settings are read once in `config.js` and passed to the modules by `init` in `src/server.js`; no module reads the environment or starts a process when it is loaded. `device.js` holds what `apps.js` and `ui.js` share, so those two never require each other.

## Adding a tool

A tool is one entry in `TOOLS` in `registry.js` (`name`, `title`, annotations through `meta(title, h)`, `description`, `inputSchema`) plus one `case` in `callTool`. Both halves are needed: an entry without a `case` fails with `Unknown tool: <name>`, a `case` without an entry is invisible. The descriptions are the only manual the assistant reads; a parameter description stays within 200 characters, and anything not needed to make the call belongs in `docs/tools.md`.

## Tests and tools

`npm test` runs `test/*.test.js` with `node:test`, without adb or a device. Wiring tests start `test/fake-adb.js` in place of adb; it answers from rules and cannot tell that a command does not exist on a real device, so it does not replace trying a change on devices.

- `tools/check-doc-examples.mjs` — code spans and output lines in the docs match the source.
- `tools/scan-secrets.mjs` — no private addresses, MACs, tokens or personal paths in the repository.
- `tools/check-release.mjs` — one version everywhere; the package contents.
- `tools/make-image-fixtures.mjs` — writes the image fixtures of `test/image.test.js`, the same bytes every time.

## Traps

**The screenshot never passes through the main thread.** `adb exec-out screencap -p` writes straight into a temporary file; only the worker reads and decodes it, and the worker ends after the frame. Piping the PNG into Node and buffering it there leaks memory frame after frame.

**One adb function.** Every adb call goes through `adb.js` (`adb()`, or `spawnAdb()` for the screenshot stream), so `adb_path`, time limits, error texts and the detection of another adb apply everywhere.

**`adbSh` is tolerant by default.** It appends `; :` to the device command: otherwise the last command of a pipeline sets the exit code and a `grep` without matches fails the whole call.

**Argument coercion.** Some clients send array, object and boolean parameters as JSON strings. `coerceArray`, `coerceBool` and `coerceObject` accept both; a new parameter that reads `args.x` directly breaks on those clients.

**Derived, not listed.** The protected set, the input method of `adb_find_and_tap` and the split choice of `adb_install` are read off the device. A list of package or model names would be right only for the devices it was written against.

**The statistics of a frame follow ImageMagick.** The dark-frame thresholds are calibrated against `%[fx:mean]` and `%[fx:standard_deviation]`, which average the per-channel mean and the per-channel sample deviation; `image.js` computes the same, not the deviation of all samples pooled.
