# Roadmap

AgentHub is published as-is. Version 0.1.0 is the only published release and
the only version tag; work lands on `main` and ships when it is ready. This
page records scope and known gaps instead of dates. Nothing here is a promise.

## Deliberately not planned

- **Touching your configuration without being asked.** `doctor` only reads,
  `sync` is an audit, and `sync -Apply` is non-writing unless the user also
  selects `-LegacyManagedSync`.
- **Credentials in the registry.** Entries reference environment variables or
  OAuth; values are never committed. See [SECURITY.md](./SECURITY.md).
- **A plugin format a host does not document.** That host gets loose skills and
  MCP configuration instead of an invented manifest.
- **Host paths that are not documented per OS.** A Windows pin (`.exe`, `.cmd`,
  `AppData`) is never guessed onto macOS or Linux.

## Known gaps

- **CI does not run every test.**
  [`tests/ci-skip.json`](./tests/ci-skip.json) lists all 22 with the reason: 16
  read a live machine or the private overlay and never run on a CI runner; 6
  exercise Windows-host features and are skipped only on macOS and Linux.
- **The mobile device lab is Windows-only.** It drives the Android emulator from
  a Windows host; iOS runs on cloud macOS boxes.
- **Native checks are partial.** File inspection covers every registered host;
  the native inventory and native-health checks exist only for the hosts named
  in the `doctor` options table, and other hosts have no equivalent.

## Proposing work

Open an issue naming the host, the file it writes, and the vendor documentation
for that format. The owner decides scope. A change that adds a second path
layout or a second source of truth is out of scope, as
[CONTRIBUTING.md](./CONTRIBUTING.md) explains.
