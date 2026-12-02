# Health sources for Signals

Poll-source templates that report an outage once and clear it on recovery: `uptime`,
`service-health`, `heartbeat` and `ssh-health`. Install one with
`./install --signals <Signals folder> --template <name> --id <id> --owner <run_…|thr_…> --settings <file>`.

The docs are in [docs/signals-health.md](../../docs/signals-health.md). Run the tests with
`node --test test/*.test.mjs`.

- `<template>/`: its config, source, rules and the Recheck action (the installer adds `lib/`)
- `lib/health.mjs`: outages in the cursor, the rules, Recheck; `lib/checks/`: one check per template
- `test/`: unit tests and each template run against a local server and fake commands
