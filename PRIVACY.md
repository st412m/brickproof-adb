# Privacy Policy

Last updated: 2026-12-06

brickproof-adb collects no data. It has no telemetry, no analytics and no account, and it sends nothing to its author or to anyone else. Everything it keeps stays on the computer that runs it and on your own devices.

## What it keeps on your computer

- **Settings:** `config.json` in the configuration directory, written only by you or by `brickproof-adb set`. The Claude Desktop extension and the Home Assistant app keep their settings in their own forms.
- **Remembered devices:** `devices.json` in the state directory: the network address of each device connected with `adb_connect`, with its model and serial number, so it can be connected again at start.
- **Snapshots:** in `<state_dir>/snapshots` (the `store` setting), one directory per device named by its model and serial number: `state.json` with the package changes made through `adb_app`, and the APK backups it makes before an uninstall or when asked.
- **Token:** `<state_dir>/token`, the secret of the HTTP server (`brickproof-adb serve` only).
- **adb:** `<state_dir>/platform-tools` when you download adb with `brickproof-adb get-adb`.
- **The adb key:** adb itself keeps the key your devices trust in `~/.android/adbkey` (in Docker `/data/.android/adbkey`).
- **Files you ask for:** `adb_pull` writes into the folders of `file_roots`, and nowhere else.
- **Temporary files:** screenshots and unpacked app bundles go through directories named `brickproof-*` in the system temp directory and are removed when the call ends.

[configuration.md](docs/configuration.md#where-settings-come-from) says where the configuration and state directories are on each system. Logs go to the standard error stream only, never to a file of their own; tool arguments appear there only with `log_requests` on, which is off by default.

## What it sends over the network

- **Your devices:** adb talks to the devices you connect, over USB or your local network. `adb_devices discover=true`, only when you ask, checks port 5555 of the addresses in your local network.
- **One download:** `brickproof-adb get-adb` downloads Google's Android SDK Platform-Tools from `dl.google.com`, after you accept Google's terms: https://developer.android.com/studio/releases/platform-tools. Google's terms and privacy policy apply to that download. Nothing else is fetched.

## What your AI client receives

Screenshots, lists of on-screen elements, log lines, file contents and every other tool result go only to the MCP client you connected brickproof-adb to, such as Claude Desktop or Claude Code. What that client does with them is governed by its own privacy policy.

## Contact

Questions about this policy: [GitHub issues](https://github.com/st412m/brickproof-adb/issues).
