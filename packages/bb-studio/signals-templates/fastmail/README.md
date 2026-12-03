# Fastmail sources for Signals

Templates for two Signals sources: `fastmail-mail` (JMAP push) and
`fastmail-calendar` (CalDAV poll, plus the invite helper). Install with
`./install --signals <Signals data folder> --comms <run_…> --home <run_…>`.

The docs, install steps and the test checklist are in
[docs/signals-fastmail.md](../../docs/signals-fastmail.md). Run the tests with
`node --test test/*.test.mjs`.

- `mail/`, `calendar/`: each source's config, scripts and actions (the installer adds `lib/`).
  `mail/actions/mail` sends a reply, forwards, archives and marks read, with its own write token.
  An email card's actions start with Archive (Send reply once it shows a draft), after this
  template is installed again over an older one; `primaryRanking` in `mail/settings.json` lets
  Signals put another first per sender (docs/signals.md, "Ranking an email's primary").
- `lib/`: the shared code (JMAP, CalDAV, iCalendar, meeting cards, rules)
- `test/`: unit and end-to-end tests, the fake Fastmail server and the live check
