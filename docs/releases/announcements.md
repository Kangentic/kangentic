---
type: Reference
title: In-app announcements
description: How the desktop app polls announcements.json every 4 hours, filters entries by version, platform and expiry, shows a banner and an Announcements page, keeps a 50-entry local archive with separate dismissed and read state, and how to publish or retract an entry safely.
tags: [announcements, feed, banner, archive]
sources:
  - resource: src/main/announcements.ts
  - resource: src/main/announcements-archive.ts
  - resource: src/shared/announcements.ts
    title: Announcement feed schema and selection
  - resource: src/renderer/components/announcements/AnnouncementsPage.tsx
    title: The Announcements page (Latest, Earlier, read marks)
  - resource: src/renderer/components/announcements/AnnouncementContent.tsx
    title: An announcement's body, sections and QR links
  - resource: src/renderer/stores/announcements-store.ts
    title: Page state, read-state writes and the unread count
---
# In-app announcements

The desktop app periodically fetches a static JSON feed, `announcements.json` on this repo's
`main` branch (served via `raw.githubusercontent.com`), and shows the highest-priority active
announcement as a dismissible banner above the board content; "Learn more" opens the Announcements
page on that announcement, with the markdown body, external links, and a QR code. There is no backend and no account: an
unreachable, malformed, or empty feed simply means no banner (offline and self-hosted setups
lose nothing). The poll runs 10 seconds after launch and every 4 hours (`src/main/announcements.ts`),
is skipped entirely under `NODE_ENV=test`, and never emits error telemetry.

The banner is not the only way in. **News on the app rail** (always present, at the rail's foot
above Settings, below the Update item while an update waits) opens the Announcements page and
carries a badge counting unread announcements. The page opens beside the rail, in the slot Agent
Monitor, Knowledge Graph and Usage Stats use, and it lists the local archive (below), so a
dismissed or expired announcement stays re-readable. `Escape`, the page's close button and News
again all close it.

The page has two headings. **Latest** sits over the most recently seen announcement, written out
in full: its date, title, body and links, then its sections side by side in two columns where the
card is wide enough. **Earlier** sits over the rest as cards, each showing its date, its title and
the start of its body. A card opens in place, at the page's full width, and shows what the latest
shows. An unread card has a blue edge and a **New** chip, and a read one says **Read**. The
banner's "Learn more" opens the page on its announcement: the latest as it stands, an earlier one
with its card open.

Feed schema (`src/shared/announcements.ts`): each entry carries `id`, `title` (banner line),
`body` (markdown intro), `links` (label + https URL; a link flagged `qr: true` renders a large
scannable QR code above its button, for phone-destined links like store opt-in pages), optional
`sections` (titled sub-messages, each `{ heading?, body?, links? }`, for one announcement that
carries several messages such as per-platform statuses), `minVersion` / `maxVersion` (inclusive
version window), `platforms` (`win32` / `darwin` / `linux`; omitted = all - note this targets
the DESKTOP OS, not the user's phone), `publishedAt` / `expiresAt` (ISO 8601), and `priority`.
Unknown fields and malformed entries are ignored, so the feed can grow without breaking released
clients; an entry needing new client behavior sets `minVersion` instead.

**Publishing warning:** an edit to `announcements.json` on `main` is a production push - it
reaches every released client within one poll cycle (about 4 hours, plus ~5 minutes of CDN
cache). Set targeting fields conservatively and put an `expiresAt` on every entry.
`tests/unit/announcements-json-valid.test.ts` validates the committed file through the real
parser on every push, so a typo'd entry (which production would silently drop) fails CI on the
content PR instead of shipping invisible.

**Deleting an expired entry is allowed.** Clients keep their own archive (below), so removing a
long-expired entry from the feed no longer takes it away from anyone who already saw it. Deleting
an entry that has NOT expired still retracts it: it leaves the active list and the banner clears.
It stays in the archive of every client that already saw it, so the Announcements page still
lists it there, and it never enters the archive of one that did not.

## The local archive

Each client keeps `<configDir>/announcements-archive.json`: every announcement that was ever
active **for that client**, most recently seen first, capped at 50 entries with the oldest pruned
on write. Ordering is by when this client first saw an entry, not by the announcement's own
`publishedAt`, so a high-priority older announcement that arrives on a later poll sorts above
entries published after it.
The poll writes it from the same filtered list the banner uses, so targeting is inherited for free
(an announcement that never matched this client never enters its history), and it is what makes the
Announcements page useful in the three cases the live feed cannot cover: the ~10 seconds before the first
poll, an offline launch, and an entry deleted upstream. An entry's stored copy is refreshed when
the feed edits it in place, but its `firstSeenAt` and read-state are not. The poll is the only
writer that filters; the ephemeral preview seeds this file directly and does not, so that targeting
guarantee holds everywhere except a preview (see the end of this section).

**Dismissed and read are different states, stored apart:**

| Concept | Stored where | Effect |
|---------|--------------|--------|
| Dismissed | `dismissedAnnouncementIds` in config | hides that announcement's banner strip |
| Read | `readAt` on its archive entry | stops the News badge counting it |

An announcement is read once the page has shown it in full. The latest counts as read as soon as
the page shows it, an Earlier card when it is opened, and the banner's "Learn more" marks its
announcement read as it opens the page. Dismissing the banner does not: a dismissed-but-unread
announcement still lights the badge, because the badge means "there is something you have not
read", not "there is a banner". The badge counts every unread entry, expired ones included.

Read-state cannot live in `dismissedAnnouncementIds` because that list prunes itself to ids still
in the active feed on every write, so it would forget an announcement the moment it expired.

**Keep an announcement short.** The page scrolls, so nothing is cut off, but the latest
announcement is written out in full at the top of the page and a long one pushes every earlier
card down. Keep the body to a few short paragraphs and the entry to two or three sections.
Sections sit two to a row where the card is wide enough, and an odd last one spans both columns.
QR links lay out side by side, so keep them to two or three as well. A closed Earlier card shows
the first paragraph of `body` as plain text, cut at two lines, so open with the sentence that
says what the announcement is. If a message wants more, it should be a link to a web page, not a
longer announcement.

Dismissals persist per-announcement-id in `dismissedAnnouncementIds` (see the
[Top-Level reference](../settings/app-config.md#top-level)). Read-state does not: it lives on the archive entry.

**The ephemeral preview seeds both states.** A `/preview` boot wipes its data directory, which
takes the archive with it, so the first poll used to re-append every announcement as unread and
relight the badge on every launch. Before Electron starts, `scripts/dev.js` now writes the archive
with every entry's `readAt` stamped AND lists those same ids in `dismissedAnnouncementIds`. Both,
because they are the separate states above: the first darkens the badge, the second keeps the
banner down. `--fresh` skips the seed, so the first-launch experience still shows announcements
unread. A regular `npm start` is unaffected: it uses the real data directory and its real
read-state.

Two limits are deliberate. The seed reads the repo's committed `announcements.json`, so an
announcement published to `main` after this worktree branched is absent from it and still arrives
unread on the next poll; that self-corrects on a rebase. And the seed applies no targeting, so a
preview's history can list an entry that `minVersion` or `platforms` would have filtered for this
client.
