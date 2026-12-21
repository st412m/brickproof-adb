# Safety

What keeps an assistant from breaking a device, layer by layer, and what is outside these guards.

## Dry run first

`disable`, `uninstall`, `enable`, `restore` and `clear` default to `dry_run=true`; `adb_install` also reports without installing by default. Only boolean `false` or a string equal to `false` after trimming and ignoring case applies these actions; other values keep the dry run. An earlier dry run is not required. Disable/uninstall previews include the package plan, system status, rollback method, guard results and advisories; enable/restore previews list the targets and recovery method, while clear lists its targets and warns about data loss. `stop` and `backup` run at once when dry_run is absent, null or empty; other supplied values preview unless explicitly false. Backup saves APKs, not app data.

Clearing an app permanently wipes its data. It creates no data backup or rollback snapshot, and `adb_app action=restore` cannot recover that data. The dry run warns about this before applying.

## The protected set, read off the device

Before `disable`, `uninstall` or `clear` the server derives a protected set from these sources:

- the current launcher;
- the active input method;
- the package installer;
- the WebView provider;
- role holders reported in a recognised format (`dumpsys role`, Android 10 and newer);
- system packages that hold a listening network socket, or register an account authenticator;
- packages whose names belong to an account stack (a supplementary heuristic);
- a small built-in core (`android`, the system UI, settings, the shell, permission and package installers, the content providers, ADBKeyBoard).

Any overlap aborts the whole call, and there is no override. The refusal names each package with where it came from:

```
REFUSED: the list contains protected packages - com.example.launcher, com.example.remote.
  com.example.launcher — launcher, roles (HOME)
  com.example.remote — roles (SYSTEM_TELEVISION_REMOTE_SERVICE), net_listener
The full set with every source: adb_app action=protected
Nothing was applied. Remove them from the list by hand; the tool has no override.
```

`stop` does not check the protected set: force-stopping a process does not remove its package or data, and the app can start again. It still checks the network guard. Both `stop` and `clear` refuse a package not listed as installed before changing any target.

`adb_app action=protected` shows the computed set and notes about unavailable sources; incomplete package lists are errors, but unreadable or unrecognised protection signals can leave packages out.

User packages detected through network sockets or account authenticators appear as advisories in disable/uninstall plans; other signals can still protect a user package.

## The network guard

A detected off-device client blocks disable, uninstall, stop and clear unless the network guard is overridden. If socket data cannot be read, the guard reports that it is blind and the action continues without that check. Detection matches a listening TCP socket with a non-loopback peer on the same local port and owner; a listening socket alone does not count, and connection direction is not independently verified.

```
REFUSED (disable): the package is currently serving a client outside the device.
  · com.example.remote - listening on ports 6466, 6467, currently serving 192.0.2.52 -> :6466
Nothing was applied. Repeat with force_network: true to override; `force` does not lift this guard.
```

A detected socket with known shared package ownership blocks the matching packages, with the link stated as unproven; unknown ownership can leave a client undetected. `force_network=true` lifts this guard and nothing else; `force` (allow a missing APK backup) does not lift it. Both overrides accept only boolean true or a trimmed, case-insensitive string true.

Disable/uninstall plans and reports carry `network_guard` with a `status`; stop/clear text reports show a warning when the guard is blind or overridden:

| `status` | Meaning |
|---|---|
| `not_serving` | no serving client was detected for the requested packages |
| `overridden` | a hit was lifted by `force_network=true` |
| `blind` | the socket table could not be read, so the action ran without this check |

## The account canary

Disable/uninstall run in batches (5 by default, `batch_size` up to 25). With the canary enabled, accounts are counted before removal and after each batch, and the launcher is checked. An unavailable account count is reported as a skipped account check. A count drop or launcher failure stops later batches and attempts to restore only the current batch; failed recovery is reported.

## Snapshots and rollback

Applied disable/uninstall changes are normally recorded in a snapshot for `adb_app action=restore`, which defaults to a dry run. Restore attempts `pm enable` for disabled packages, `cmd package install-existing` for removed system packages and installation from the APK backup for removed user packages; missing backups or device errors can prevent recovery. A failed snapshot save stops later removal batches and names changes already made with manual recovery advice; device changes and saving the snapshot are not atomic.

After each removal batch or restore, the package list is read once to verify the changes; if that list is unavailable or incomplete, the device's answer decides and accepted changes are marked not verified. A change that did not take effect is reported as failed and adds no new snapshot entry; an earlier entry can remain. A warning from the device is retained when the package list confirms success.

A snapshot belongs to the device, not to the connection: its directory in the store is named after the device's model and serial number (`ro.product.model`, `ro.serialno`), so the same phone over USB, over `ip:5555` and over wireless debugging shares one snapshot. A device that reports no usable serial number (empty, `unknown`, or one of the placeholder serials many cheap boxes share) keeps a snapshot per connection, and the results say so. `adb_app action=state` shows the snapshot, its key and where the key came from.

Snapshots are local by default; restore needs access to the configured store and any required APK backups, and a shared store has no machine isolation.

## Uninstalling is off by default

`action=uninstall` or `action=disable mode=uninstall` needs `allow_uninstall` (off by default). APK backup is attempted by default; `force=true` permits a failed backup or `backup=false`, which can leave a user app without a recovery source. It lifts neither protected-package nor network checks. Uninstall-dialog intents (`DELETE`, `UNINSTALL_PACKAGE`) also require `allow_uninstall`; the device's own screens remain outside this guard.

## `allow_shell`

`adb_shell` runs anything the device's shell user may run, past every guard above, so it is off by default and the name of this project does not cover it. While it is off, `adb_app action=launch` also refuses the dialling intents (`CALL`, `CALL_PRIVILEGED`, `CALL_EMERGENCY`).

There is no tool for changing settings; refusals explain how to change the corresponding switch and restart the server.

## A damaged snapshot

When a snapshot operation finds readable but damaged `state.json`, it refuses before changing packages, keeps the damaged file aside as `state.json.broken-<time>`, and lists it in `adb_app action=state`. Read-permission errors refuse without moving the file. The next call uses a valid older snapshot if available, otherwise an empty one.

## Input

The normal `adb_text` answer reports a character count rather than the text and tells the assistant not to retry a wrong password or PIN. With `log_requests` on, typed-text arguments and pairing codes are masked; error redaction leaves one-character secrets unchanged and does not cover every tool result or note.

## Outside these guards

- `adb_shell` with `allow_shell` on.
- `adb_push` overwrites files on the device.
- Uninstalling through the device's own screens with input tools.
- What an app does after it is launched or tapped.
