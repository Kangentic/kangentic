/**
 * The platforms Kangentic recognises as a task artifact (#1056): a design, a
 * diagram, a requirements document, a prototype. THE one place to look for
 * which links are supported and how each is matched. A link to any other site
 * can still be added by hand or by an agent over MCP; it shows a generic link
 * icon and its host.
 *
 * Read by main (detection), the retrieval worker (links in agent messages) and
 * the renderer (the logo and name), so it is pure: no imports, no I/O.
 *
 * To add a platform, add one entry here, a logo keyed by its `id` in
 * `src/renderer/components/artifact-platform-marks.ts`, and its row in
 * `docs/integrations/artifacts.md` (`tests/unit/artifact-platforms.test.ts`
 * fails when the doc and this table disagree).
 *
 * Each pattern was checked against the vendor's own share links. A platform
 * whose link shape no source confirms is left out rather than guessed: a wrong
 * pattern either misses every link or claims another site's.
 */

/** What kind of thing a platform holds. Groups the docs table. */
export type ArtifactPlatformKind = 'design' | 'ai' | 'whiteboard' | 'document' | 'design-system' | 'tracker';

/**
 * Where a platform's links are picked up without anyone asking:
 * - `messages`: wherever a link appears, an agent's messages and terminal
 *   output included. Designs, diagrams and generated apps: a link to one is
 *   almost always about the task.
 * - `description`: only from the task description (and an agent's own publish).
 *   Documents: agents cite docs all the time, so a doc link in passing would
 *   flood the list.
 * - `manual`: never. Trackers and boards: agents name issues constantly, and
 *   the task's own PR and source issue have their own places.
 */
export type ArtifactDetection = 'messages' | 'description' | 'manual';

export interface ArtifactLinkPattern {
  /** The host, without `www.`. A leading `*.` matches any subdomain (and not the bare domain). */
  host: string;
  /** Tested against the URL's path. Absent: any path. */
  path?: RegExp;
  /** Tested against the URL's query, `?` included. Absent: any query. */
  search?: RegExp;
  /** Tested against the URL's fragment, `#` included. Absent: any fragment. */
  hash?: RegExp;
}

export interface ArtifactPlatform {
  /** Stable id. Also the key of the platform's logo. */
  id: string;
  /** The product's name, as its maker writes it. Never translated. */
  name: string;
  kind: ArtifactPlatformKind;
  detection: ArtifactDetection;
  patterns: readonly ArtifactLinkPattern[];
  /** A readable name read out of the link itself, when the link carries one. */
  nameFromUrl?: (url: URL) => string | null;
  /**
   * The fragment points inside the page (a board of a canvas), so links that
   * differ only in it are one artifact (`artifactKey`). Left unset where the
   * fragment is the document itself, as for Excalidraw, draw.io and Mermaid.
   */
  fragmentIsAnchor?: true;
  /**
   * The query parameters that say which page a link opens, for a link whose path is the same for
   * every page (`/open?id=<id>`). The short link keeps the first one the link carries.
   */
  identityParameters?: readonly string[];
}

function words(slug: string): string | null {
  let text: string;
  try {
    text = decodeURIComponent(slug);
  } catch {
    text = slug;
  }
  const cleaned = text.replace(/[-_]+/g, ' ').trim();
  return cleaned === '' ? null : cleaned;
}

function segment(url: URL, index: number): string | null {
  return url.pathname.split('/').filter((part) => part !== '')[index] ?? null;
}

/** Figma: `/design/<key>/<File-name>`. */
function figmaName(url: URL): string | null {
  const name = segment(url, 2);
  return name ? words(name) : null;
}

/** Notion and Whimsical end a readable slug with an id: `Launch-plan-1a2b3c...`. */
function slugBeforeId(url: URL): string | null {
  const last = url.pathname.split('/').filter((part) => part !== '').pop();
  if (!last) return null;
  const withoutId = last.replace(/-[A-Za-z0-9]{20,}$/, '');
  return withoutId === last || withoutId === '' ? null : words(withoutId);
}

/**
 * GitHub: `owner/repo #12` for an issue, a pull request or a discussion. Only
 * on github.com: a gist's or a Pages site's path names no issue.
 */
function githubName(url: URL): string | null {
  if (url.hostname.toLowerCase().replace(/^www\./, '') !== 'github.com') return null;
  const [owner, repository, kind, number] = url.pathname.split('/').filter((part) => part !== '');
  if ((kind === 'issues' || kind === 'pull' || kind === 'discussions') && number) return `${owner}/${repository} #${number}`;
  return null;
}

/**
 * Substack: the post slug, in `<pub>.substack.com/p/<slug>` and
 * `open.substack.com/pub/<pub>/p/<slug>`. Read by position, because a
 * publication can itself be called `p`.
 */
function substackName(url: URL): string | null {
  const slug = /^(?:\/pub\/[^/]+)?\/p\/([^/]+)/.exec(url.pathname)?.[1];
  return slug ? words(slug) : null;
}

/**
 * Outline: the title slug before a document's 10-character url id, in
 * `/doc/<slug>-<urlId>` and in a share's `/s/<share>/doc/<slug>-<urlId>`.
 */
function outlineName(url: URL): string | null {
  const slug = /^(?:\/s\/[^/]+)?\/doc\/([^/]+)-[A-Za-z0-9]{10}(?:\/|$)/.exec(url.pathname)?.[1];
  // `untitled` is Outline's stand-in for an empty title: the short link says more.
  return slug && slug !== 'untitled' ? words(slug) : null;
}

/** Jira: the issue key, `KEY-12`. */
function jiraName(url: URL): string | null {
  return /^\/browse\/([A-Z][A-Z0-9]*-\d+)/.exec(url.pathname)?.[1] ?? null;
}

/** A YouTube video, Short, live stream, embed or playlist, on the desktop and the mobile host alike. */
const YOUTUBE_PATH = /^\/(watch$|playlist$|(shorts|live|embed)\/[\w-]+)/;

/**
 * A Sentry issue in each shape Sentry's own routes serve: `/issues/<id>`,
 * `/organizations/<org>/issues/<id>`, and the older `/<org>/issues/<id>` and
 * `/<org>/<project>/issues/<id>`. The id is a number or a short id (`WEB-7R`),
 * matched strictly, because the issue list (`/issues/`) and alert rules
 * (`/issues/alerts/...`) share the path. `/api/0/issues/<id>` is an API
 * endpoint, not a page.
 */
const SENTRY_ISSUE_PATH = /^\/(?!api\/)(?:[^/]+\/){0,2}issues\/(\d+|[A-Z0-9][A-Z0-9_-]*-[A-Z0-9]+)(\/|$)/;

export const ARTIFACT_PLATFORMS: readonly ArtifactPlatform[] = [
  // ── Design and prototyping ──
  {
    id: 'figma', name: 'Figma', kind: 'design', detection: 'messages', nameFromUrl: figmaName,
    // Figma keeps adding path words (design, file, proto, board, slides, deck,
    // buzz, site, make), so any word followed by a file key matches. A key
    // holds a capital or a digit; a second word of plain lowercase letters is
    // one of Figma's own pages (`/pricing/enterprise`, `/community/plugin`).
    patterns: [{ host: 'figma.com', path: /^\/[a-z]+\/(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{6,}/ }, { host: '*.figma.site' }],
  },
  { id: 'penpot', name: 'Penpot', kind: 'design', detection: 'messages', patterns: [{ host: 'design.penpot.app', hash: /^#\/(view|workspace)/ }] },
  { id: 'sketch', name: 'Sketch', kind: 'design', detection: 'messages', patterns: [{ host: 'sketch.com', path: /^\/(s|preview)\// }] },
  {
    id: 'framer', name: 'Framer', kind: 'design', detection: 'messages',
    patterns: [{ host: 'framer.com', path: /^\/(projects|share)\// }, { host: '*.framer.app' }, { host: '*.framer.website' }],
  },
  {
    id: 'zeplin', name: 'Zeplin', kind: 'design', detection: 'messages',
    patterns: [{ host: 'app.zeplin.io', path: /^\/(project|styleguide)\// }, { host: 'zpl.io', path: /^\/\w+/ }],
  },
  {
    id: 'canva', name: 'Canva', kind: 'design', detection: 'messages',
    patterns: [{ host: 'canva.com', path: /^\/design\/[^/]+/ }, { host: 'canva.link', path: /^\/\w+/ }],
  },
  { id: 'uxpin', name: 'UXPin', kind: 'design', detection: 'messages', patterns: [{ host: 'preview.uxpin.com', path: /^\/\w+/ }] },
  { id: 'axure', name: 'Axure', kind: 'design', detection: 'messages', patterns: [{ host: '*.axshare.com' }, { host: 'app.axure.cloud', path: /^\/\w+/ }] },
  { id: 'protopie', name: 'ProtoPie', kind: 'design', detection: 'messages', patterns: [{ host: 'cloud.protopie.io', path: /^\/p\// }] },
  { id: 'balsamiq', name: 'Balsamiq', kind: 'design', detection: 'messages', patterns: [{ host: 'balsamiq.cloud', path: /^\/\w+/ }] },
  { id: 'uizard', name: 'Uizard', kind: 'design', detection: 'messages', patterns: [{ host: 'app.uizard.io', path: /^\/p\// }] },
  { id: 'stitch', name: 'Stitch', kind: 'design', detection: 'messages', patterns: [{ host: 'stitch.withgoogle.com', path: /^\/(projects|preview)\// }] },
  // In maintenance mode; links to old prototypes still open.
  { id: 'adobexd', name: 'Adobe XD', kind: 'design', detection: 'messages', patterns: [{ host: 'xd.adobe.com', path: /^\/view\// }] },

  // ── Made by an AI tool ──
  {
    id: 'claude', name: 'Claude', kind: 'ai', detection: 'messages',
    // A design canvas links each board as `#page-...` or `#artboard-...`.
    fragmentIsAnchor: true,
    patterns: [
      { host: 'claude.ai', path: /^\/(artifact|public\/artifacts|code\/artifact)\// },
      // The old artifact host. It redirects, and links to it are still around.
      { host: 'claude.site', path: /^\/artifacts\// },
    ],
  },
  { id: 'chatgpt', name: 'ChatGPT', kind: 'ai', detection: 'messages', patterns: [{ host: 'chatgpt.com', path: /^\/canvas\/shared\// }] },
  {
    id: 'gemini', name: 'Gemini', kind: 'ai', detection: 'messages',
    patterns: [{ host: 'g.co', path: /^\/gemini\/share\// }, { host: 'gemini.google.com', path: /^\/share\// }],
  },
  { id: 'v0', name: 'v0', kind: 'ai', detection: 'messages', patterns: [{ host: 'v0.app', path: /^\/chat\// }, { host: 'v0.dev', path: /^\/(chat|t)\// }] },
  { id: 'lovable', name: 'Lovable', kind: 'ai', detection: 'messages', patterns: [{ host: 'lovable.dev', path: /^\/projects\// }, { host: '*.lovable.app' }] },
  { id: 'bolt', name: 'Bolt', kind: 'ai', detection: 'messages', patterns: [{ host: 'bolt.new', path: /^\/~\// }, { host: '*.bolt.host' }] },

  // ── Whiteboards and diagrams ──
  { id: 'miro', name: 'Miro', kind: 'whiteboard', detection: 'messages', patterns: [{ host: 'miro.com', path: /^\/app\/(board|live-embed)\// }] },
  {
    id: 'excalidraw', name: 'Excalidraw', kind: 'whiteboard', detection: 'messages',
    // The drawing, or its key, is in the fragment.
    patterns: [{ host: 'excalidraw.com', hash: /^#(json|room)=/ }, { host: 'link.excalidraw.com', path: /^\/p\/readonly\// }],
  },
  { id: 'tldraw', name: 'tldraw', kind: 'whiteboard', detection: 'messages', patterns: [{ host: 'tldraw.com', path: /^\/(f|p|r|ro|v|s)\// }] },
  { id: 'whimsical', name: 'Whimsical', kind: 'whiteboard', detection: 'messages', nameFromUrl: slugBeforeId, patterns: [{ host: 'whimsical.com', path: /-[A-Za-z0-9]{22}$/ }] },
  {
    id: 'lucid', name: 'Lucid', kind: 'whiteboard', detection: 'messages',
    patterns: [
      { host: 'lucid.app', path: /^\/(lucidchart|publicSegments)\// },
      { host: 'lucidchart.com', path: /^\/(documents|lucidchart|publicSegments)\// },
    ],
  },
  {
    id: 'drawio', name: 'draw.io', kind: 'whiteboard', detection: 'messages',
    // The fragment names where the diagram lives (Google Drive, OneDrive, GitHub, a URL, ...).
    patterns: [{ host: 'app.diagrams.net', hash: /^#[GWHAUR]/ }, { host: 'app.draw.io', hash: /^#[GWHAUR]/ }, { host: 'viewer.diagrams.net' }],
  },
  { id: 'mermaid', name: 'Mermaid', kind: 'whiteboard', detection: 'messages', patterns: [{ host: 'mermaid.live', path: /^\/(edit|view)/, hash: /^#(pako|base64):/ }] },

  // ── Documents and wikis ──
  // Google: never `*.google.com`, which would make every developer docs, console and support link in
  // a description an artifact. `/u/<n>/` names one of several signed-in accounts. Chromium's own docs
  // link Docs, Sheets, Slides and Drawings files that way.
  { id: 'googledocs', name: 'Google Docs', kind: 'document', detection: 'description', patterns: [{ host: 'docs.google.com', path: /^\/document\/(u\/\d+\/)?d\// }] },
  { id: 'googleslides', name: 'Google Slides', kind: 'document', detection: 'description', patterns: [{ host: 'docs.google.com', path: /^\/presentation\/(u\/\d+\/)?d\// }] },
  { id: 'googlesheets', name: 'Google Sheets', kind: 'document', detection: 'description', patterns: [{ host: 'docs.google.com', path: /^\/spreadsheets\/(u\/\d+\/)?d\// }] },
  // No Google source shows a form's own link with an account number (`/forms/u/<n>/d/<id>`), so it is left out.
  { id: 'googleforms', name: 'Google Forms', kind: 'document', detection: 'description', patterns: [{ host: 'docs.google.com', path: /^\/forms\/d\// }] },
  { id: 'googledrawings', name: 'Google Drawings', kind: 'document', detection: 'description', patterns: [{ host: 'docs.google.com', path: /^\/drawings\/(u\/\d+\/)?d\// }] },
  {
    id: 'googledrive', name: 'Google Drive', kind: 'document', detection: 'description', identityParameters: ['id'],
    // A file, a folder (as Google's Vertex AI SDK and its garf library write one), and the older
    // open link, which BigQuery's docs still give and which holds its id in the query.
    patterns: [
      { host: 'drive.google.com', path: /^\/file\/d\// },
      { host: 'drive.google.com', path: /^\/drive\/(u\/\d+\/)?folders\/[\w-]+/ },
      { host: 'drive.google.com', path: /^\/open$/, search: /[?&]id=[\w-]+/ },
    ],
  },
  {
    id: 'notion', name: 'Notion', kind: 'document', detection: 'description', nameFromUrl: slugBeforeId,
    patterns: [{ host: 'app.notion.com', path: /^\/p\// }, { host: 'notion.so', path: /^\/.+/ }, { host: '*.notion.site', path: /^\/.+/ }],
  },
  { id: 'confluence', name: 'Confluence', kind: 'document', detection: 'description', patterns: [{ host: '*.atlassian.net', path: /^\/wiki\// }] },
  {
    id: 'outline', name: 'Outline', kind: 'document', detection: 'description', nameFromUrl: outlineName,
    // A document is `/doc/<slug>-<urlId>` with a 10-character id, and a public share is
    // `/s/<share>` (Outline's own routes and models). Team sites only: a self-hosted Outline on
    // its own domain cannot be told apart by host. A collection (`/collection/<slug>-<id>`) is
    // left out, since no source shows one shared as a reference.
    patterns: [
      { host: '*.getoutline.com', path: /^\/doc\/[^/]*-[A-Za-z0-9]{10}(?:\/|$)/ },
      { host: '*.getoutline.com', path: /^\/s\/[^/]+/ },
    ],
  },
  {
    id: 'microsoft365', name: 'Microsoft 365', kind: 'document', detection: 'description',
    // Word, Excel, PowerPoint, PDF and folder share links. Whiteboard and Loop files share this way too.
    patterns: [{ host: '*.sharepoint.com', path: /^\/:[wxpbf]:\// }, { host: '1drv.ms', path: /^\/\w/ }],
  },
  { id: 'loom', name: 'Loom', kind: 'document', detection: 'description', patterns: [{ host: 'loom.com', path: /^\/(share|embed)\// }] },
  {
    id: 'youtube', name: 'YouTube', kind: 'document', detection: 'description', identityParameters: ['v', 'list'],
    // The mobile host is listed on its own: `*.youtube.com` would also claim
    // YouTube Music and Studio. A channel page (`/@handle`, `/channel/`) is not
    // an artifact.
    patterns: [
      { host: 'youtube.com', path: YOUTUBE_PATH },
      { host: 'm.youtube.com', path: YOUTUBE_PATH },
      { host: 'youtu.be', path: /^\/[\w-]{6,}/ },
    ],
  },
  { id: 'coda', name: 'Coda', kind: 'document', detection: 'description', patterns: [{ host: 'coda.io', path: /^\/d\// }, { host: 'docs.superhuman.com', path: /^\/d\// }] },
  { id: 'obsidian', name: 'Obsidian', kind: 'document', detection: 'description', patterns: [{ host: 'publish.obsidian.md', path: /^\/[^/]+/ }] },
  {
    id: 'granola', name: 'Granola', kind: 'document', detection: 'description',
    // A note is `notes.granola.ai/d/<id>` (Granola's API `web_url`, and the host its help pages
    // name for shared notes). No source shows a shared folder's link, so it is left out.
    patterns: [{ host: 'notes.granola.ai', path: /^\/d\/[\w-]+/ }],
  },
  {
    id: 'substack', name: 'Substack', kind: 'document', detection: 'description', nameFromUrl: substackName,
    // A post on its publication's subdomain, and the app's share link, which
    // redirects there. A publication on its own domain cannot be told apart by
    // host. No source confirms the bare-domain shapes (`substack.com/@<handle>/p-<id>`,
    // `substack.com/home/post/p-<id>`), so they are left out and still report as
    // an unrecognised domain.
    patterns: [{ host: 'open.substack.com', path: /^\/pub\/[^/]+\/p\/[^/]+/ }, { host: '*.substack.com', path: /^\/p\/[^/]+/ }],
  },

  // ── Design systems ──
  { id: 'storybook', name: 'Storybook', kind: 'design-system', detection: 'messages', patterns: [{ host: '*.chromatic.com' }] },
  { id: 'zeroheight', name: 'zeroheight', kind: 'design-system', detection: 'messages', patterns: [{ host: 'zeroheight.com', path: /^\/\w+\/(v|p)\// }, { host: '*.zeroheight.com', path: /^\/\w+\/(v|p)\// }] },

  // ── Trackers and boards: recognised, never detected ──
  {
    id: 'github', name: 'GitHub', kind: 'tracker', detection: 'manual', nameFromUrl: githubName,
    // One entry for every GitHub shape, all of them manual. Code, gists and Pages
    // sites get no detected document entry of their own. An imported GitHub
    // issue's body becomes the task description, and issue bodies link to code
    // all the time. Agents cite library docs on `*.github.io` just as often.
    // A pull request is recognised for its logo and name only. Manual detection
    // never adds one by itself, and the task's own PR lives in `prUrl`.
    // A bare repository root is left out. Its shape (`/<a>/<b>`) is also every
    // GitHub page like `/features/actions`, so a root link still reports as an
    // unrecognised domain.
    patterns: [
      { host: 'github.com', path: /^\/[^/]+\/[^/]+\/(issues|pull|discussions)\/\d+/ },
      { host: 'github.com', path: /^\/[^/]+\/[^/]+\/(blob|tree)\// },
      { host: 'github.com', path: /^\/[^/]+\/[^/]+\/wiki(\/|$)/ },
      { host: 'github.com', path: /^\/[^/]+\/[^/]+\/releases\/(tag\/[^/]+|latest)/ },
      { host: 'github.com', path: /^\/(orgs|users)\/[^/]+\/projects\/\d+/ },
      { host: 'gist.github.com', path: /^\/([^/]+\/)?[0-9a-f]{20,}/ },
      { host: '*.github.io' },
    ],
  },
  { id: 'azuredevops', name: 'Azure DevOps', kind: 'tracker', detection: 'manual', patterns: [{ host: 'dev.azure.com', path: /\/_(workitems|boards|wiki)\// }] },
  { id: 'jira', name: 'Jira', kind: 'tracker', detection: 'manual', nameFromUrl: jiraName, patterns: [{ host: '*.atlassian.net', path: /^\/browse\/[A-Z][A-Z0-9]*-\d+/ }] },
  { id: 'linear', name: 'Linear', kind: 'tracker', detection: 'manual', patterns: [{ host: 'linear.app', path: /^\/[^/]+\/(issue|project)\// }] },
  {
    id: 'sentry', name: 'Sentry', kind: 'tracker', detection: 'manual',
    // Sentry's routes are the same on every host, so an organization's subdomain, a region host
    // (`us.sentry.io`) and the bare domain share one path. A self-hosted Sentry on its own domain
    // cannot be told apart by host.
    patterns: [{ host: '*.sentry.io', path: SENTRY_ISSUE_PATH }, { host: 'sentry.io', path: SENTRY_ISSUE_PATH }],
  },
  { id: 'trello', name: 'Trello', kind: 'tracker', detection: 'manual', patterns: [{ host: 'trello.com', path: /^\/[bc]\// }] },
  { id: 'gitlab', name: 'GitLab', kind: 'tracker', detection: 'manual', patterns: [{ host: 'gitlab.com', path: /^\/.+\/-\/(issues|work_items|boards|merge_requests)\/\d+/ }] },
  { id: 'bitbucket', name: 'Bitbucket', kind: 'tracker', detection: 'manual', patterns: [{ host: 'bitbucket.org', path: /^\/[^/]+\/[^/]+\/pull-requests\/\d+/ }] },
];

/**
 * Whitespace or a control character inside a link. The URL parser drops a tab
 * or a newline and parses what is left, but the link is stored as written, and
 * a newline in it would start a line of its own in an agent's prompt
 * (`{{artifacts}}`) and in a tool result.
 */
const UNSAFE_LINK_CHARACTER = /[\s\p{Cc}]/u;

/** A link parsed as an http(s) URL, or null for anything else. */
export function parseArtifactUrl(text: string): URL | null {
  const link = text.trim();
  if (UNSAFE_LINK_CHARACTER.test(link)) return null;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** `host` is already lowercase with no leading `www.`. */
function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return host === pattern;
}

/** The platform a link belongs to, or null for a link to anywhere else. */
export function artifactPlatformOf(link: string | URL): ArtifactPlatform | null {
  const url = typeof link === 'string' ? parseArtifactUrl(link) : link;
  if (!url) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  for (const platform of ARTIFACT_PLATFORMS) {
    for (const pattern of platform.patterns) {
      if (!hostMatches(pattern.host, host)) continue;
      if (pattern.path && !pattern.path.test(url.pathname)) continue;
      if (pattern.search && !pattern.search.test(url.search)) continue;
      if (pattern.hash && !pattern.hash.test(url.hash)) continue;
      return platform;
    }
  }
  return null;
}

/**
 * One key per artifact, so the same link added twice is one row. The scheme and
 * host are lowercased and a trailing slash dropped. The query stays: for Figma
 * it names the frame. The fragment stays too, since for Excalidraw, draw.io and
 * Mermaid it IS the document, except on a platform whose fragment only points
 * inside the page (`fragmentIsAnchor`): every board of one Claude canvas is one
 * artifact.
 */
export function artifactKey(link: string): string {
  const url = parseArtifactUrl(link);
  if (!url) return link.trim();
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : '';
  const hash = url.hash !== '' && artifactPlatformOf(url)?.fragmentIsAnchor ? '' : url.hash;
  return `https://${host}${url.port ? `:${url.port}` : ''}${path}${url.search}${hash}`;
}

/** The name a link carries for itself, when its platform knows how to read one. */
export function artifactNameFromUrl(link: string): string | null {
  const url = parseArtifactUrl(link);
  if (!url) return null;
  return artifactPlatformOf(url)?.nameFromUrl?.(url) ?? null;
}

/**
 * The link cut down to host and path, for a row with no name: `docs.google.com/document/d/1xR4`.
 * A platform's identity parameter stays, or every Drive open link would read `drive.google.com/open`.
 */
export function artifactShortLink(link: string): string {
  const url = parseArtifactUrl(link);
  if (!url) return link;
  const hostAndPath = `${url.hostname.replace(/^www\./, '')}${url.pathname === '/' ? '' : url.pathname}`;
  for (const parameter of artifactPlatformOf(url)?.identityParameters ?? []) {
    // Read from the raw query: a decoded value could put a newline in a name an agent reads.
    const value = new RegExp(`[?&]${parameter}=([\\w-]+)`).exec(url.search)?.[1];
    if (value) return `${hostAndPath}?${parameter}=${value}`;
  }
  return hostAndPath;
}

// A control character ends a link: terminal output wraps a coloured or
// underlined link in escape sequences (`\x1b[4mhttps://...\x1b[0m`), and the
// closing one would otherwise be read as the link's last characters.
// Stops at `](`, which no link holds, so Markdown that writes the address as its
// own text (`[https://x](https://x)`) is two mentions of one link, not one glued run.
const URL_IN_TEXT = /https?:\/\/(?:[^\s<>"'`\p{Cc}\]]|\](?!\())+/gu;

const CLOSING_BRACKET_OPENERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** A run of underscores, or the blank line that ends a paragraph and any emphasis in it. */
const UNDERSCORES_OR_BLANK_LINE = /_+|\n[ \t]*\r?\n/g;

/** What an underscore that opens emphasis never follows: a word, or the middle of an address. */
const NOT_BEFORE_EMPHASIS = /[\p{L}\p{N}/=&?#%+.-]/u;

/** What comes just before a Markdown link's address: `](`, then a space or `<` at most. */
const MARKDOWN_ADDRESS_START = /\]\([ \t]*<?$/;

/**
 * Reads how many underscores of emphasis are open at a place in `source`: 1 inside `_see
 * https://...`, 0 where none opened or the last was closed. It is also 0 for a Markdown link's
 * address, which emphasis cannot close inside. Ask in ascending order: the reader
 * moves forward only, so a text full of links is read once. The answer depends on the text and
 * the place alone, so every reader over one text trims a link the same way.
 */
function openUnderscoresReader(source: string): (index: number) => number {
  const tokens = source.matchAll(UNDERSCORES_OR_BLANK_LINE);
  let token = tokens.next();
  let open = 0;
  return (index) => {
    while (!token.done && token.value.index < index) {
      const run = token.value[0];
      const before = source[token.value.index - 1] ?? ' ';
      const after = source[token.value.index + run.length] ?? ' ';
      if (run[0] !== '_') open = 0;
      else if (/\S/.test(after) && !NOT_BEFORE_EMPHASIS.test(before)) open = run.length;
      else if (/\S/.test(before) && !/[\p{L}\p{N}]/u.test(after)) open = 0;
      token = tokens.next();
    }
    return MARKDOWN_ADDRESS_START.test(source.slice(Math.max(0, index - 4), index)) ? 0 : open;
  };
}

/**
 * Punctuation that ends a sentence or wraps a link, not the link itself.
 *
 * A trailing underscore can be the last character of an id (a Drive folder's, whose id ends its
 * link), and cutting it points the link at another page. So after a character an id can hold, only
 * the underscores that close emphasis opened before `start`, the link's place in the text, go.
 *
 * One pass to count the brackets, one backward pass to trim, and one slice:
 * agent output can hold a link-shaped run hundreds of kilobytes long, and a
 * trim that rescans the candidate for every character it drops is quadratic.
 */
function trimLinkTail(candidate: string, start: number, openUnderscoresAt: (index: number) => number): string {
  const counts: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 };
  for (const character of candidate) {
    if (character in counts) counts[character] += 1;
  }
  let closable = candidate.includes('_') ? openUnderscoresAt(start) : 0;
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1];
    if (last === '_') {
      let runStart = end - 1;
      while (runStart > 0 && candidate[runStart - 1] === '_') runStart -= 1;
      const endsAnId = runStart > 0 && /[\w-]/.test(candidate[runStart - 1]);
      const trimmed = endsAnId ? Math.min(end - runStart, closable) : end - runStart;
      closable -= Math.min(trimmed, closable);
      end -= trimmed;
      if (end > runStart) break;
      continue;
    }
    if ('.,;:!?*~'.includes(last)) {
      end -= 1;
      continue;
    }
    // A closing bracket belongs to the link only when the link opened it:
    // `File_(v2)` keeps its bracket, `(see https://x/y)` loses the stray one.
    const opener = CLOSING_BRACKET_OPENERS[last];
    if (opener !== undefined && counts[last] > counts[opener]) {
      counts[last] -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

/** Every link-shaped run in a piece of text, in the order written, with its trailing punctuation off. */
function* linkCandidates(text: string): Generator<string> {
  const openUnderscoresAt = openUnderscoresReader(text);
  for (const match of text.matchAll(URL_IN_TEXT)) yield trimLinkTail(match[0], match.index, openUnderscoresAt);
}

/**
 * The artifact links in a piece of text, in the order written, each once.
 * `documents: false` leaves out document platforms (an agent's messages);
 * `true` keeps them (a task description). Tracker links are never returned:
 * they are added only by a person or an agent.
 */
export function findArtifactLinks(text: string, options: { documents: boolean }): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const link of linkCandidates(text)) {
    const platform = artifactPlatformOf(link);
    if (!platform || platform.detection === 'manual') continue;
    if (platform.detection === 'description' && !options.documents) continue;
    const key = artifactKey(link);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(link);
  }
  return found;
}

/** A found link, named by its Markdown link text when that names the page (a `TaskArtifactInput`). */
export interface NamedArtifactLink {
  url: string;
  name?: string;
  nameFrom?: 'link';
}

/**
 * A Markdown link's text and the address it opens: `[Pricing page](https://...)`. The text
 * may hold one level of balanced brackets (`[Checkout [v2] flow]`). A bracket after `!` opens
 * an image and one after `\` is a plain character, so neither starts a link.
 */
const MARKDOWN_LINK = /(?<![!\\])\[((?:[^[\]\n]|\[[^[\]\n]*\]){1,200})\]\(\s*<?(https?:\/\/[^\s<>"'`\p{Cc}]+)/gu;

/** A CommonMark link reference definition: `[label]: https://...`, at most three spaces in, in a block quote too. */
const LINK_DEFINITION = /^(?:[ \t]*>)*[ \t]{0,3}\[([^[\]\n]{1,200})\]:[ \t]*<?(https?:\/\/[^\s<>"'`\p{Cc}]+)/gmu;

/**
 * A reference link: full `[text][label]`, collapsed `[text][]`, or shortcut `[text]`. A bracket
 * followed by `(` is an inline link and one followed by `:` is a definition, so neither counts.
 * Nor does one right after `]`: it is the label of the link or image before it (`![Logo][1]`).
 * The text nests as an inline link's does. A shortcut with brackets in it matches no definition,
 * since a label holds none.
 */
const REFERENCE_LINK = /(?<![!\\\]])\[((?:[^[\]\n]|\[[^[\]\n]*\]){1,200})\](?:\[([^[\]\n]{0,200})\])?(?![(:[])/gu;

/** A link label as CommonMark matches it: case folded, trimmed, inner whitespace collapsed. */
function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** A code fence line, inside list indentation or a block quote: three or more backticks or tildes, then the rest. */
const FENCE_LINE = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})([^\n]*)$/;

/** A blank line: where a paragraph, and so a code span, ends. */
const BLANK_LINE = /\n[ \t]*\r?\n/g;

/** `text` with its characters from `start` to `end` turned to spaces, newlines kept. */
function blankRanges(text: string, ranges: Array<[start: number, end: number]>): string {
  if (ranges.length === 0) return text;
  const parts: string[] = [];
  let position = 0;
  for (const [start, end] of ranges) {
    parts.push(text.slice(position, start), text.slice(start, end).replace(/[^\n]/g, ' '));
    position = end;
  }
  parts.push(text.slice(position));
  return parts.join('');
}

/**
 * The fenced code blocks: a fence line, up to a closing fence of the same character at
 * least as long. A fence that never closes is left as text, where CommonMark runs it to
 * the end, because a cut message is not a whole document and code to the end would take
 * the name of every link after it. A terminal's tail that starts inside a block still
 * pairs its closing fence with the next opening one. That costs the names between the
 * two blocks, never a link.
 */
function fencedCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let open: { start: number; character: string; length: number } | null = null;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const fence = FENCE_LINE.exec(text.slice(lineStart, lineEnd));
    if (fence !== null) {
      const character = fence[1][0];
      if (open === null) {
        // A backtick fence's info string holds no backtick: "```js```" is a code span.
        if (character === '~' || !fence[2].includes('`')) open = { start: lineStart, character, length: fence[1].length };
      } else if (character === open.character && fence[1].length >= open.length && fence[2].trim() === '') {
        ranges.push([open.start, lineEnd]);
        open = null;
      }
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return ranges;
}

/**
 * The inline code spans: a run of backticks up to the next run of the same length in the
 * same paragraph. A run with no partner is plain text. Each run is read once, so a message
 * full of stray backticks costs no more than one with none.
 */
function codeSpanRanges(text: string): Array<[number, number]> {
  const runs = [...text.matchAll(/`+/g)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
  if (runs.length < 2) return [];
  const blanks = [...text.matchAll(BLANK_LINE)].map((match) => match.index);
  // The next run of the same length, for each run.
  const nextSameLength = new Array<number>(runs.length).fill(-1);
  const latestByLength = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const length = runs[index].end - runs[index].start;
    nextSameLength[index] = latestByLength.get(length) ?? -1;
    latestByLength.set(length, index);
  }
  // The first blank line at or after a position, by binary search.
  const firstBlankFrom = (position: number): number => {
    let low = 0;
    let high = blanks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (blanks[middle] < position) low = middle + 1;
      else high = middle;
    }
    return low < blanks.length ? blanks[low] : Infinity;
  };
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < runs.length) {
    const partner = nextSameLength[index];
    if (partner !== -1 && firstBlankFrom(runs[index].end) > runs[partner].start) {
      ranges.push([runs[index].start, runs[partner].end]);
      index = partner + 1;
    } else {
      index += 1;
    }
  }
  return ranges;
}

/**
 * `text` with its code turned to spaces, so a link written as an example (`` `[Name](url)` ``,
 * or inside a fenced block) names nothing. Every other character keeps its place.
 */
function withoutCode(text: string): string {
  const fenced = text.includes('```') || text.includes('~~~') ? blankRanges(text, fencedCodeRanges(text)) : text;
  return fenced.includes('`') ? blankRanges(fenced, codeSpanRanges(fenced)) : fenced;
}

/** Each written link with its text and where it starts, inline and reference links alike. */
function markdownLinkMentions(source: string): Array<{ index: number; text: string; url: string }> {
  const mentions: Array<{ index: number; text: string; url: string }> = [];
  if (!source.includes('](') && !source.includes(']:')) return mentions;
  const text = withoutCode(source);
  // A link is found in the text with its code blanked, and its words read back from the
  // source at the same place, so code inside link text (`` [`checkout-flow`](url) ``) still names it.
  const writtenText = (match: RegExpExecArray | RegExpMatchArray): string => {
    const start = (match.index ?? 0) + 1;
    return source.slice(start, start + match[1].length).replace(/`+/g, '');
  };
  // The address ends its match in both patterns. It is trimmed against the source, as
  // `linkCandidates` trims it, or a name would be filed under a link no one found.
  const trimmedAddress = (match: RegExpExecArray, openUnderscoresAt: (index: number) => number): string =>
    trimLinkTail(match[2], match.index + match[0].length - match[2].length, openUnderscoresAt);
  if (text.includes('](')) {
    const openUnderscoresAt = openUnderscoresReader(source);
    for (const match of text.matchAll(MARKDOWN_LINK)) {
      mentions.push({ index: match.index, text: writtenText(match), url: trimmedAddress(match, openUnderscoresAt) });
    }
  }
  if (text.includes(']:')) {
    // The first definition of a label is the one that counts.
    const definitions = new Map<string, string>();
    const openUnderscoresAt = openUnderscoresReader(source);
    for (const match of text.matchAll(LINK_DEFINITION)) {
      const label = normalizeLinkLabel(match[1]);
      if (!definitions.has(label)) definitions.set(label, trimmedAddress(match, openUnderscoresAt));
    }
    if (definitions.size > 0) {
      for (const match of text.matchAll(REFERENCE_LINK)) {
        // A collapsed or shortcut link's label is its text.
        const written = writtenText(match);
        const label = normalizeLinkLabel(match[2] ? match[2] : written);
        const url = definitions.get(label);
        if (url !== undefined) mentions.push({ index: match.index, text: written, url });
      }
    }
  }
  return mentions.sort((left, right) => left.index - right.index);
}

/** Link text that says nothing about the page, compared lowercased with its end punctuation off. */
const GENERIC_LINK_TEXT = new Set(['here', 'click here', 'link', 'this link', 'the link', 'this', 'that', 'it', 'open', 'open it', 'view', 'view it', 'see', 'url', 'page', 'this page', 'the page']);

/** What a link's text may add to its platform's name and still name only the platform: `[Figma file](...)`. */
const PLATFORM_NOUNS = new Set(['board', 'canvas', 'deck', 'design', 'diagram', 'doc', 'document', 'file', 'folder', 'link', 'page', 'project', 'prototype', 'sheet', 'site', 'whiteboard']);

/** Text that names only the link's platform (`Figma`, `the Miro board`, `Google Doc`), which the platform's logo already says. */
function namesOnlyPlatform(lowered: string, platformName: string): boolean {
  const text = lowered.replace(/^(?:the|a|an|my|our|this)\s+/, '').trim();
  // Each word may be plural on its own ("Figma files", "Google Slides deck"), and "canvas" keeps its s.
  const platform = platformName.toLowerCase().replace(/s$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nouns = [...PLATFORM_NOUNS].join('|');
  return new RegExp(`^${platform}s?(?:\\s+(?:${nouns})(?:e?s)?)?$`).test(text);
}

/** The longest link text kept as a name. Longer text is a sentence, not a name. */
const MAX_LINK_TEXT_NAME = 120;

/**
 * A Markdown link's text as a name for its page, or null when it names nothing:
 * empty, generic ("here", "this link"), only the platform's name ("Figma", "Miro
 * board"), an address (the link written out, or a bare `figma.com/...`), or a sentence.
 */
function nameFromLinkText(text: string, url: string): string | null {
  // An image inside the link (`[![Logo](logo.png)](url)`) is a picture, not words.
  const name = text.replace(/!\[[^[\]\n]*\]\([^()\n]*\)/g, '').replace(/^[*_`\s]+|[*_`\s]+$/g, '').replace(/\s+/g, ' ');
  if (name.length === 0 || name.length > MAX_LINK_TEXT_NAME) return null;
  const lowered = name.toLowerCase().replace(/[.,;:!?]+$/, '');
  if (GENERIC_LINK_TEXT.has(lowered)) return null;
  const platform = artifactPlatformOf(url);
  if (platform !== null && namesOnlyPlatform(lowered, platform.name)) return null;
  if (name.includes('://') || (!/\s/.test(name) && /\.[a-z]{2,}(?:[/:?#]|$)/i.test(name))) return null;
  return name;
}

/**
 * The artifact links in a piece of text, as `findArtifactLinks` finds them, each
 * named by its Markdown link text when it has some that names the page, inline
 * (`[Name](url)`) or by reference (`[Name][1]` with `[1]: url`). The first named
 * mention of a link gives its name, marked `link` so a publish's title still
 * replaces it.
 */
export function findNamedArtifactLinks(text: string, options: { documents: boolean }): NamedArtifactLink[] {
  const links = findArtifactLinks(text, options);
  if (links.length === 0) return [];
  const names = new Map<string, string>();
  for (const mention of markdownLinkMentions(text)) {
    const key = artifactKey(mention.url);
    if (names.has(key)) continue;
    const name = nameFromLinkText(mention.text, mention.url);
    if (name !== null) names.set(key, name);
  }
  return links.map((url) => {
    const name = names.get(artifactKey(url));
    return name === undefined ? { url } : { url, name, nameFrom: 'link' };
  });
}

/** Every http(s) link in a piece of text, recognised or not, for a source that adds any link (an agent's own publish). */
export function findLinks(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const link of linkCandidates(text)) {
    if (!parseArtifactUrl(link) || seen.has(link)) continue;
    seen.add(link);
    found.push(link);
  }
  return found;
}

const PRIVATE_SUFFIXES = ['.local', '.localhost', '.internal', '.intranet', '.lan', '.home', '.home.arpa', '.corp', '.test', '.example', '.invalid', '.ts.net'];

/**
 * Whether a host is one never to report anywhere: a name that only means
 * something inside a private network (a bare name, an IP address, a reserved
 * suffix), or a Tailscale machine name (`.ts.net`). Tailscale Funnel can make
 * that machine public, but it is still one person's machine, and its name is
 * never useful to report. Each suffix keeps its leading dot, so `notts.net` is
 * not private. A fully qualified name's trailing dot (`nas.local.`) is not part
 * of the name.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || !host.includes('.')) return true;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return true;
  return PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
