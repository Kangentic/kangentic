# Releases

## Shipping a release

* [Deployment](deployment.md) - How a release ships and installs update: auto-update per platform, Linux updates in the home folder and through the package manager, the release.yml sequence (draft, build matrix, asset check, publish, npm, demo with its posters, package manager channels), shipping the web demo between releases, the Homebrew and winget channels and what the in-app updater does under each, signing secrets, the merged macOS update feed, rollback and cache clearing.
* [Scheduled checks](scheduled-checks.md) - The workflows that run on a schedule to catch what breaks with no commit (a dead signing credential, an agent CLI release that changes what Kangentic reads, a published release that lost a file, a domain near its end date), what reads each one, what to do when one is red, and what is deliberately not checked.
* [Release smoke checklist](release-checklist.md) - The manual smoke test run against a packaged build with a real authenticated OpenCode CLI (create, plan, finish, resume, conversation continuity), the macOS launch overlay check, and what to do when a step fails.

## User-facing notices

* [In-app announcements](announcements.md) - How the desktop app polls announcements.json every 4 hours, filters entries by version, platform and expiry, counts unread ones on News in the app rail, shows them on an Announcements page, keeps a 50-entry local archive with per-entry read state, and how to publish or retract an entry safely.
