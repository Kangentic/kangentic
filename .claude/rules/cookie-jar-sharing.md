---
paths:
  - src/main/browser/**
  - src/devtools/main/cookie-jar-routes.ts
  - src/shared/browser/browser-partition.ts
---

# Rule: browser cookie jars are copied only through `cookie-seed.ts`, and localhost is never copied

The embedded Browser pane shares a project's identity-provider (Google, etc.) login across its
tasks by COPYING non-localhost cookies between per-task jars via a project identity jar, while
keeping each task's `localhost` dev-app session isolated (decision 33 in
`docs/architecture/embedded-browser/decision-log.md`). Two failures would be silent and serious: a copy path that bypasses
the localhost exclusion would leak one task's dev-server session into another's jar (or into the
shared identity jar, then into every task), reintroducing the exact cross-worktree collision the
per-task keying prevents; and a second, ad-hoc cookie-copy path would let that invariant drift.

## The rule

- **All reading and writing of a browser jar's cookies goes through
  `src/main/browser/cookie-seed.ts`.** `copyCookies` is the only cookie-copy primitive;
  `cookieToSetDetails` is the only `Cookie` -> `CookiesSetDetails` translation. Nothing else calls
  `session.fromPartition(...).cookies.get(...)` / `.set(...)` to move cookies between jars.
- **`isLocalCookieDomain` (in `cookie-seed.ts`) is the SINGLE localhost exclusion.** Every copy and
  every write-back excludes it (`copyCookies` defaults `excludeLocal` true; the jar-seeder
  write-back skips it). Do not add a second definition of "is this localhost", and do not copy a
  cookie without passing it through this check. It strips a cookie domain's leading dot and
  delegates to `isLoopbackHost` (`src/main/browser/loopback-host.ts`: `localhost`, `*.localhost`,
  `127.0.0.0/8`, `::1`), the one loopback definition, which the popup title reads too.
- **The sanctioned cookie-API users are exactly three files:** `cookie-seed.ts` (the primitive),
  `src/main/browser/jar-seeder.ts` (the load-boundary sync + one-way identity write-back), and
  `src/devtools/main/cookie-jar-routes.ts` (the dev-only rig). A new file that needs to touch jar
  cookies routes through `cookie-seed.ts`; if it genuinely must call the cookie API directly, it
  carries a `// cookie-copy-ok: <reason>` marker on the call line.
- **Partition names stay self-describing and task-keyed.** Jars are
  `persist:kng-<projectId>-<taskId>` and `persist:kng-<projectId>-identity`
  (`browserPartitionForTask` / `browserPartitionForProjectIdentity` in `browser-partition.ts`),
  never keyed by worktree path - that keying is what lets a jar follow a task and lets the sweep
  parse a jar back to its project + task.
- **A project's Command Terminals share one jar, `persist:kng-<projectId>-terminals`.** They run
  in one project root on one HEAD, so they serve one dev server, and one login to it is shared.
  Every jar consumer asks `browserPartitionForOwner(projectId, ownerKey)`, which maps a Command
  Terminal owner key (`src/shared/browser/browser-owner.ts`) to that jar and a task id to the task's, so
  an owner key never becomes a jar name the sweep cannot parse. `parseKngPartitionDir` knows it as
  `terminals`, the sweep keeps it while its project exists (like the identity jar), and Clear
  browser data enumerates it. Identity seeding reaches it through `jar-seeder.ts` like any task jar.
- **A task's Design agent uses the task's jar.** Its hidden page (#1517) has an owner key of its
  own, `design-agent::<taskId>`, and `browserPartitionForOwner` maps that key to
  `browserPartitionForTask(projectId, taskId)`. No jar is named after the key, so the sweep parses
  nothing new, and a sign-in the user makes in the task's Browser pane is the Designer's on its
  next load. That is how a Designer gets past a sign-in page nobody can answer on a hidden page.
  The two never share a page, only cookies and `localStorage`.

## Enforcement (self-maintaining)

- **Test:** `tests/unit/cookie-jar-sharing.test.ts` scans `src/**` (whitespace-insensitively, so a
  line-wrapped `.cookies\n.set(` is still caught) and fails on any `.cookies.set(` / `.cookies.get(`
  outside the three allowlisted files without a `// cookie-copy-ok: <reason>` marker. The marker is
  read per CALL SITE through the shared reader (`tests/unit/helpers/opt-out-marker.ts`), on the
  line or in the comment block directly above it. It used to be read per FILE, on a bare
  `includes`, so one marker anywhere waived every cookie call in that file and a marker with no
  reason waived it just as well. It also asserts that
  `cookie-seed.ts` defines `isLocalCookieDomain` and that both `copyCookies` and the jar-seeder
  write-back reference it, so the localhost exclusion cannot be silently removed, and that its
  body calls `isLoopbackHost`, so a private copy of the loopback rule cannot come back. Runs in CI via
  `npm run test:unit`.
- **Review:** `/code-review` flags a new cookie-copy path or a partition keyed by anything other
  than task identity.

## Scope

The embedded-browser cookie-sharing subsystem: `src/main/browser/cookie-seed.ts`,
`jar-seeder.ts`, `browser-partition-cleanup.ts`, the dev rig, and `src/shared/browser/browser-partition.ts`.
Does not govern `clearStorageData` (which wipes a jar, not copies it) or non-browser cookie use.
