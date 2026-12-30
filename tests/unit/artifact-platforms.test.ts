/**
 * The artifact platform table and the link readers built on it (#1056). A user
 * loses: a Figma, Miro or Excalidraw link that no longer lands on the task, a
 * pricing page that suddenly does or a pull request picked up from an agent's
 * messages, a sentence's full stop
 * glued onto a link, or the same link listed twice under a different spelling.
 *
 * Every platform needs a real-shaped sample here, so adding a platform to
 * `ARTIFACT_PLATFORMS` without proving its pattern fails this file.
 *
 * Red-green: loosen the Figma path pattern to any path and the near-miss test
 * fails; drop `trimLinkTail`'s bracket rule and the bracket test fails; skip
 * `withoutCode` or the `!` lookbehind and the code-and-image case fails; drop
 * the blank-line bound on code spans and the backtick case fails; find the next
 * blank line by walking the list and the linear-time case times out. Trim every
 * trailing `_` and the Drive folder cases fail; never trim one and the emphasis
 * cases fail; build the underscore reader per link and the 20,000-link case
 * times out.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  ARTIFACT_PLATFORMS,
  artifactKey,
  artifactNameFromUrl,
  artifactPlatformOf,
  artifactShortLink,
  findArtifactLinks,
  findLinks,
  findNamedArtifactLinks,
  isPrivateHost,
  parseArtifactUrl,
} from '../../src/shared/artifacts/artifact-platforms';
import { ARTIFACT_PLATFORM_MARKS } from '../../src/renderer/components/artifact-platform-marks';

const NOTION_ID = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
const WHIMSICAL_ID = 'Ab12Cd34Ef56Gh78Ij90Kl';

/** One real-shaped link per platform id. */
const SAMPLE_LINKS: Record<string, string> = {
  figma: 'https://www.figma.com/design/AbC123xyz/My-File?node-id=1-2',
  penpot: 'https://design.penpot.app/#/view?file-id=abc',
  sketch: 'https://sketch.com/s/abc-123',
  framer: 'https://framer.com/projects/Site--abc123',
  zeplin: 'https://app.zeplin.io/project/abc123',
  canva: 'https://www.canva.com/design/DAF123abc/view',
  uxpin: 'https://preview.uxpin.com/abc123',
  axure: 'https://abc123.axshare.com/',
  protopie: 'https://cloud.protopie.io/p/abc123',
  balsamiq: 'https://balsamiq.cloud/abc/def',
  uizard: 'https://app.uizard.io/p/abc123',
  stitch: 'https://stitch.withgoogle.com/projects/123456',
  adobexd: 'https://xd.adobe.com/view/abc-123/',
  claude: 'https://claude.ai/public/artifacts/abc-123',
  chatgpt: 'https://chatgpt.com/canvas/shared/abc123',
  gemini: 'https://gemini.google.com/share/abc123',
  v0: 'https://v0.app/chat/abc123',
  lovable: 'https://lovable.dev/projects/abc-123',
  bolt: 'https://bolt.new/~/abc-123',
  miro: 'https://miro.com/app/board/uXjVabc123=/',
  excalidraw: 'https://excalidraw.com/#json=abc123,def456',
  tldraw: 'https://www.tldraw.com/s/v2_abc123',
  whimsical: `https://whimsical.com/launch-flow-${WHIMSICAL_ID}`,
  lucid: 'https://lucid.app/lucidchart/abc-123/edit',
  drawio: 'https://app.diagrams.net/#Gabc123',
  mermaid: 'https://mermaid.live/edit#pako:abc123',
  googledocs: 'https://docs.google.com/document/d/1xR4abc/edit',
  googleslides: 'https://docs.google.com/presentation/d/1xR4abc/edit',
  googlesheets: 'https://docs.google.com/spreadsheets/d/1xR4abc/edit',
  googleforms: 'https://docs.google.com/forms/d/1xR4abc/edit',
  googledrawings: 'https://docs.google.com/drawings/d/1xR4abc/edit',
  googledrive: 'https://drive.google.com/file/d/1xR4abc/view',
  notion: `https://www.notion.so/Launch-plan-${NOTION_ID}`,
  confluence: 'https://acme.atlassian.net/wiki/spaces/ENG/pages/123456',
  outline: 'https://acme.getoutline.com/doc/launch-plan-CB6Ipl9Cdc',
  microsoft365: 'https://contoso.sharepoint.com/:w:/s/team/abc123',
  loom: 'https://www.loom.com/share/abc123',
  youtube: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  substack: 'https://on.substack.com/p/substack-seo-guide',
  coda: 'https://coda.io/d/My-Doc_dabc123',
  obsidian: 'https://publish.obsidian.md/team-notes/Launch+plan',
  granola: 'https://notes.granola.ai/d/f3e45e0f-24cc-480b-9a6c-8b1f5e3d7a2c',
  storybook: 'https://main--abc123.chromatic.com/',
  zeroheight: 'https://zeroheight.com/abc123/v/1',
  github: 'https://github.com/owner/repo/issues/3',
  azuredevops: 'https://dev.azure.com/org/project/_workitems/edit/12',
  jira: 'https://acme.atlassian.net/browse/ENG-12',
  linear: 'https://linear.app/acme/issue/ENG-1',
  sentry: 'https://acme.sentry.io/issues/7899985131/',
  trello: 'https://trello.com/c/Xk92LmQa/138-invite-emails',
  gitlab: 'https://gitlab.com/acme/web/-/work_items/214',
  bitbucket: 'https://bitbucket.org/acme/web/pull-requests/12',
};

describe('artifactPlatformOf', () => {
  it('has a sample link for every platform, and none for a platform that is gone', () => {
    const ids = ARTIFACT_PLATFORMS.map((platform) => platform.id).sort();
    expect(Object.keys(SAMPLE_LINKS).sort()).toEqual(ids);
  });

  it.each(Object.entries(SAMPLE_LINKS))('recognises a %s link as that platform', (id, link) => {
    expect(artifactPlatformOf(link)?.id).toBe(id);
  });

  it('accepts a URL object as well as a string', () => {
    expect(artifactPlatformOf(new URL(SAMPLE_LINKS.figma))?.id).toBe('figma');
  });

  it.each([
    ['a Figma marketing page', 'https://www.figma.com/pricing'],
    ['a Figma pricing sub-page', 'https://www.figma.com/pricing/enterprise'],
    ['a Figma blog post', 'https://www.figma.com/blog/introducing'],
    ['a Figma community plugin', 'https://www.figma.com/community/plugin/123456/Name'],
    ['the Google Docs root', 'https://docs.google.com/'],
    ['the Google Docs home page of one account', 'https://docs.google.com/document/u/0/'],
    ['the Google Drive home page', 'https://drive.google.com/'],
    ['the My Drive page of one account', 'https://drive.google.com/drive/u/0/my-drive'],
    ['a Google Drive folder path with no folder id', 'https://drive.google.com/drive/folders/'],
    ['a Google Drive open link with no file id', 'https://drive.google.com/open?usp=sharing'],
    ['a Google Drive open link whose file id is empty', 'https://drive.google.com/open?id='],
    ['a Google Drive open link with only a parameter that ends in id', 'https://drive.google.com/open?userid=1xR4abc'],
    ['a Drive path that only starts like the open link', 'https://drive.google.com/openfolder?id=1xR4abc'],
    ['a Google Forms link with an account number, a shape no source shows', 'https://docs.google.com/forms/u/1/d/1xR4abc/edit'],
    ['a Google developer docs page', 'https://developers.google.com/workspace/drive/api/guides/folder'],
    ['a Google Cloud console page', 'https://console.cloud.google.com/storage/browser?project=acme-web'],
    ['a Google support page', 'https://support.google.com/drive/answer/2494822?id=2'],
    ['a YouTube channel handle', 'https://www.youtube.com/@acme'],
    ['a YouTube channel id', 'https://www.youtube.com/channel/UCabc123'],
    ['a YouTube custom channel', 'https://www.youtube.com/c/acme'],
    ['a path that only starts like a YouTube watch page', 'https://www.youtube.com/watchlist'],
    ['a path that only starts like a YouTube playlist page', 'https://www.youtube.com/playlists'],
    ['a youtu.be link with no video id', 'https://youtu.be/'],
    ['a youtu.be link with a too-short video id', 'https://youtu.be/abc'],
    ['a GitHub release list, not a tag', 'https://github.com/owner/repo/releases'],
    ['a GitHub path that only starts like the wiki', 'https://github.com/owner/repo/wikis'],
    ['a GitHub gist profile with no gist id', 'https://gist.github.com/octocat'],
    ['a Substack bare-domain post', 'https://substack.com/p/some-slug'],
    ['a Substack bare-domain app post', 'https://substack.com/home/post/p-123'],
    ['a YouTube search', 'https://www.youtube.com/results?search_query=kanban'],
    ['the YouTube home page', 'https://www.youtube.com/'],
    ['a YouTube Music track', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['the Substack home page', 'https://substack.com/'],
    ['a Substack publication home page', 'https://acme.substack.com/'],
    ['a Substack archive', 'https://acme.substack.com/archive'],
    ['a bare GitHub repository root', 'https://github.com/owner/repo'],
    ['a GitHub marketing page', 'https://github.com/features/actions'],
    ['the bare GitHub Pages domain', 'https://github.io/'],
    ['the bare Obsidian Publish host', 'https://publish.obsidian.md/'],
    ['the Granola marketing home page', 'https://granola.ai/'],
    ['a Granola blog post', 'https://www.granola.ai/blog/how-to-share-meeting-notes'],
    ['a Granola help page', 'https://docs.granola.ai/help-center/sharing/sharing-notes'],
    ['a Granola help page on the older host', 'https://help.granola.ai/article/sharing-notes'],
    ['the Granola notes app root', 'https://notes.granola.ai/'],
    ['a Granola notes path with no note id', 'https://notes.granola.ai/d/'],
    ['the Outline marketing site', 'https://www.getoutline.com/'],
    ['an Outline marketing page', 'https://www.getoutline.com/pricing'],
    ['an Outline team home page', 'https://acme.getoutline.com/home'],
    ['an Outline team root', 'https://acme.getoutline.com/'],
    ['an Outline collection', 'https://acme.getoutline.com/collection/engineering-AbCdE12345'],
    ['an Outline doc path with no 10-character id', 'https://acme.getoutline.com/doc/launch-plan-abc'],
    ['an Outline doc path with an id longer than 10 characters', 'https://acme.getoutline.com/doc/launch-plan-CB6Ipl9Cdcextra'],
    ['the Sentry marketing home page', 'https://sentry.io/'],
    ['a Sentry marketing page', 'https://sentry.io/welcome/'],
    ['a Sentry docs page about issues', 'https://docs.sentry.io/product/issues/'],
    ['a Sentry blog post', 'https://blog.sentry.io/issues-explained/'],
    ['a Sentry issue list', 'https://acme.sentry.io/issues/'],
    ['a Sentry alert rule under the issues path', 'https://acme.sentry.io/issues/alerts/rules/details/12/'],
    ['a Sentry issue list in the organization path', 'https://sentry.io/organizations/acme/issues/'],
    ['a Sentry issue id that runs into other text', 'https://acme.sentry.io/issues/7899985131abc'],
    ['a Sentry API endpoint', 'https://us.sentry.io/api/0/issues/7899985131/'],
    ['Excalidraw with no drawing in the fragment', 'https://excalidraw.com/'],
    ['a host that only ends like Figma', 'https://notfigma.com/design/abc123/x'],
    ['the bare domain of a wildcard pattern', 'https://framer.app/'],
    ['a non-http link', 'ftp://www.figma.com/design/AbC123xyz/x'],
    ['not a link', 'figma design file'],
  ])('does not recognise %s', (_label, link) => {
    expect(artifactPlatformOf(link)).toBeNull();
  });

  it.each([
    ['design', 'https://www.figma.com/design/AbC123xyz/F'],
    ['proto', 'https://www.figma.com/proto/abc123def/F'],
    ['board', 'https://www.figma.com/board/XyZ987abc/F'],
  ])('still recognises a Figma %s link with a real file key', (_word, link) => {
    expect(artifactPlatformOf(link)?.id).toBe('figma');
  });

  it.each([
    ['googledocs', 'a document with an account number', 'https://docs.google.com/document/u/1/d/1xR4abc/edit'],
    ['googleslides', 'a presentation with an account number', 'https://docs.google.com/presentation/u/0/d/1xR4abc/edit'],
    ['googlesheets', 'a spreadsheet with an account number', 'https://docs.google.com/spreadsheets/u/12/d/1xR4abc/edit#gid=0'],
    ['googledrawings', 'a drawing with an account number', 'https://docs.google.com/drawings/u/1/d/1xR4abc/edit'],
    ['googledrive', 'a folder', 'https://drive.google.com/drive/folders/1xR4_ab-c'],
    ['googledrive', 'a shared folder', 'https://drive.google.com/drive/folders/1xR4abc?usp=sharing'],
    ['googledrive', 'a folder with an account number', 'https://drive.google.com/drive/u/0/folders/1xR4abc'],
    ['googledrive', 'an open link', 'https://drive.google.com/open?id=1xR4abc'],
    ['googledrive', 'an open link whose id is not the first parameter', 'https://drive.google.com/open?usp=drive_fs&id=1xR4abc'],
    ['youtube', 'a share link', 'https://youtu.be/dQw4w9WgXcQ'],
    ['youtube', 'a Short', 'https://www.youtube.com/shorts/tPEE9ZwTmy0'],
    ['youtube', 'a live stream', 'https://www.youtube.com/live/jfKfPfyJRdk'],
    ['youtube', 'an embed', 'https://www.youtube.com/embed/dQw4w9WgXcQ'],
    ['youtube', 'a playlist', 'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'],
    ['youtube', 'a mobile video', 'https://m.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['substack', 'an app share link', 'https://open.substack.com/pub/on/p/substack-seo-guide'],
    ['outline', 'a document being edited', 'https://acme.getoutline.com/doc/launch-plan-CB6Ipl9Cdc/edit'],
    ['outline', 'a public share', 'https://docs.getoutline.com/s/guide'],
    ['outline', 'a page inside a public share', 'https://docs.getoutline.com/s/guide/doc/getting-started-CB6Ipl9Cdc'],
    ['github', 'a pull request', 'https://github.com/owner/repo/pull/3'],
    ['github', 'a discussion', 'https://github.com/vercel/next.js/discussions/95130'],
    ['github', 'a file', 'https://github.com/github/codeql/blob/main/README.md'],
    ['github', 'a folder', 'https://github.com/microsoft/vscode/tree/main/src'],
    ['github', 'the wiki home', 'https://github.com/microsoft/vscode/wiki'],
    ['github', 'a wiki page', 'https://github.com/microsoft/vscode/wiki/How-to-Contribute'],
    ['github', 'a release', 'https://github.com/microsoft/vscode/releases/tag/1.90.0'],
    ['github', 'the latest release', 'https://github.com/microsoft/vscode/releases/latest'],
    ['github', 'a project', 'https://github.com/orgs/acme/projects/4'],
    ['github', 'a gist', 'https://gist.github.com/octocat/6cad326836d38bd3a7ae'],
    ['github', 'a Pages site', 'https://acme.github.io/docs/'],
    ['sentry', 'an issue by its short id', 'https://acme.sentry.io/issues/DESKTOP-7R/'],
    ['sentry', 'an event inside an issue', 'https://acme.sentry.io/issues/7899985131/events/0123456789abcdef0123456789abcdef/'],
    ['sentry', 'an issue filtered by project', 'https://acme.sentry.io/issues/7899985131?project=42'],
    ['sentry', 'an issue in the organization path', 'https://sentry.io/organizations/acme/issues/7899985131/'],
    ['sentry', 'an issue by its short id in the organization path', 'https://sentry.io/organizations/acme/issues/DESKTOP-7R/'],
    ['sentry', 'an issue in the organization path on a region host', 'https://us.sentry.io/organizations/acme/issues/7899985131/'],
    ['sentry', 'an issue in the older path with the organization first', 'https://sentry.io/acme/issues/DESKTOP-7R/'],
    ['sentry', 'an issue in the older path with organization and project', 'https://sentry.io/acme/web/issues/7899985131/'],
  ])('recognises a %s link: %s', (id, _shape, link) => {
    expect(artifactPlatformOf(link)?.id).toBe(id);
  });

  it('matches a wildcard pattern on a real subdomain', () => {
    expect(artifactPlatformOf('https://my-site.framer.app/')?.id).toBe('framer');
  });

  it('ignores host case', () => {
    expect(artifactPlatformOf('https://WWW.Figma.com/design/AbC123xyz/x')?.id).toBe('figma');
  });
});

describe('findArtifactLinks', () => {
  const figma = SAMPLE_LINKS.figma;
  const docs = SAMPLE_LINKS.googledocs;

  it('strips sentence punctuation after a link', () => {
    expect(findArtifactLinks(`See ${figma}. Then ${SAMPLE_LINKS.miro}, and more!`, { documents: false }))
      .toEqual([figma, SAMPLE_LINKS.miro]);
  });

  it('strips a closing bracket the link did not open', () => {
    expect(findArtifactLinks(`(see ${figma})`, { documents: false })).toEqual([figma]);
  });

  it('keeps a closing bracket the link did open', () => {
    const link = 'https://www.figma.com/design/AbC123xyz/File_(v2)';
    expect(findArtifactLinks(`Open ${link}.`, { documents: false })).toEqual([link]);
  });

  it('keeps the fragment for Excalidraw, draw.io and Mermaid', () => {
    const text = `${SAMPLE_LINKS.excalidraw} ${SAMPLE_LINKS.drawio} ${SAMPLE_LINKS.mermaid}`;
    expect(findArtifactLinks(text, { documents: false }))
      .toEqual([SAMPLE_LINKS.excalidraw, SAMPLE_LINKS.drawio, SAMPLE_LINKS.mermaid]);
  });

  it('returns each link once, however it is spelled', () => {
    const plain = 'https://www.figma.com/design/AbC123xyz/My-File';
    const text = `${plain} and again ${plain} and ${plain.replace('www.', '')}/`;
    expect(findArtifactLinks(text, { documents: false })).toEqual([plain]);
  });

  it('leaves out a document platform for an agent message and keeps it for a description', () => {
    const text = `${figma} ${docs}`;
    expect(findArtifactLinks(text, { documents: false })).toEqual([figma]);
    expect(findArtifactLinks(text, { documents: true })).toEqual([figma, docs]);
  });

  it('never returns a tracker link', () => {
    const text = `${SAMPLE_LINKS.github} ${SAMPLE_LINKS.jira} ${SAMPLE_LINKS.linear} ${SAMPLE_LINKS.sentry} ${SAMPLE_LINKS.trello} ${SAMPLE_LINKS.gitlab} ${SAMPLE_LINKS.bitbucket} https://gitlab.com/acme/web/-/merge_requests/7`;
    expect(findArtifactLinks(text, { documents: false })).toEqual([]);
    expect(findArtifactLinks(text, { documents: true })).toEqual([]);
  });

  // An imported GitHub issue's body becomes the description, and it links to code all the time.
  it('never returns a GitHub pull request, file, gist or Pages link, though each is recognised', () => {
    const links = [
      'https://github.com/owner/repo/pull/3',
      'https://github.com/owner/repo/blob/main/src/index.ts',
      'https://gist.github.com/octocat/6cad326836d38bd3a7ae',
      'https://acme.github.io/docs/',
    ];
    for (const link of links) expect(artifactPlatformOf(link)?.id).toBe('github');
    expect(findArtifactLinks(links.join(' '), { documents: true })).toEqual([]);
  });

  it('keeps a YouTube or Substack link for a description only', () => {
    const text = `${SAMPLE_LINKS.youtube} ${SAMPLE_LINKS.substack}`;
    expect(findArtifactLinks(text, { documents: false })).toEqual([]);
    expect(findArtifactLinks(text, { documents: true })).toEqual([SAMPLE_LINKS.youtube, SAMPLE_LINKS.substack]);
  });

  it('keeps a Google Drive folder and a Google Drawings link for a description only', () => {
    const folder = 'https://drive.google.com/drive/folders/1xR4abc';
    const text = `${folder} ${SAMPLE_LINKS.googledrawings}`;
    expect(findArtifactLinks(text, { documents: false })).toEqual([]);
    expect(findArtifactLinks(text, { documents: true })).toEqual([folder, SAMPLE_LINKS.googledrawings]);
  });

  it('reads a link out of markdown', () => {
    expect(findArtifactLinks(`The [mockup](${figma}) is ready`, { documents: false })).toEqual([figma]);
  });

  it('returns nothing for text with no links', () => {
    expect(findArtifactLinks('nothing to see', { documents: true })).toEqual([]);
  });

  it('ends a link at a control character, so terminal escape sequences are not part of it', () => {
    const text = '\x1b[4mhttps://www.figma.com/design/AbC123xyz/F\x1b[0m';
    expect(findArtifactLinks(text, { documents: false })).toEqual(['https://www.figma.com/design/AbC123xyz/F']);
  });

  // A quadratic trim took minutes on this input: the default test timeout is the signal.
  it('trims a run of 200,000 stray closing brackets and still finds the link', () => {
    const link = 'https://www.figma.com/design/AbC123xyz/F';
    expect(findArtifactLinks(link + ')'.repeat(200000), { documents: false })).toEqual([link]);
  });
});

// A Drive folder's id ends its link, so a trailing `_` can be the id's last character.
describe('a trailing underscore', () => {
  const folder = 'https://drive.google.com/drive/folders/1xR4abc_';
  const file = 'https://drive.google.com/drive/folders/1xR4abc';

  it.each([
    ['bare', folder],
    ['before a full stop', `Assets are in ${folder}.`],
    ['as a Markdown link', `[Assets](${folder})`],
    ['inside asterisks', `*${folder}*`],
    ['after a word that holds one', `Set my_var from ${folder}`],
    ['after a path that holds one', `Copy src/_shared to ${folder}`],
    ['after emphasis that already closed', `The _word_ then ${folder}`],
    ['the address of a Markdown link in an italic sentence', `_see [Assets](${folder}) today_`],
    ['the address of a Markdown link in angle brackets, in italics', `_see [Assets](<${folder}>) today_`],
  ])('stays on a link that is %s', (_label, text) => {
    expect(findArtifactLinks(text, { documents: true })).toEqual([folder]);
    expect(findLinks(text)).toEqual([folder]);
  });

  it('stays on a named link, inline or by reference, which keeps its name', () => {
    const named = [{ url: folder, name: 'Assets', nameFrom: 'link' }];
    expect(findNamedArtifactLinks(`[Assets](${folder})`, { documents: true })).toEqual(named);
    expect(findNamedArtifactLinks(`[Assets][1]\n\n[1]: ${folder}`, { documents: true })).toEqual(named);
  });

  it.each([
    ['around a link', `_${file}_`, file],
    ['doubled around a link', `__${file}__`, file],
    ['closing a phrase that ends in a link', `_see ${file}_`, file],
    ['closing emphasis after an id that ends in one', `_${folder}_`, folder],
    ['closing emphasis past a full stop, after an id that ends in one', `_see ${folder}._`, folder],
    ['opened in an earlier paragraph, which closes nothing', `_see this\n\n${folder}`, folder],
  ])('is trimmed only as emphasis: %s', (_label, text, expected) => {
    expect(findArtifactLinks(text, { documents: true })).toEqual([expected]);
    expect(findLinks(text)).toEqual([expected]);
  });

  // Reading the text again for each link is quadratic here: the default test timeout is the signal.
  it('reads many links that end in one, and a long run of them, in linear time', () => {
    const links = Array.from({ length: 20_000 }, (_value, index) => `${file}${index}_`);
    expect(findLinks(links.join(' '))).toHaveLength(links.length);
    const named = links.map((link, index) => `[Assets ${index}](${link})`).join(' ');
    expect(findNamedArtifactLinks(named, { documents: true })).toHaveLength(links.length);
    const run = '_'.repeat(200_000);
    expect(findLinks(file + run)).toEqual([file + run]);
    expect(findLinks(`${run}see ${file}${run}`)).toEqual([file]);
  });
});

describe('findNamedArtifactLinks', () => {
  const figma = 'https://www.figma.com/design/AbC123xyz/My-File';
  const miro = SAMPLE_LINKS.miro;

  it('names a link by its Markdown link text, and leaves a bare link unnamed', () => {
    expect(findNamedArtifactLinks(`Saved the [**Checkout flow**](${figma}). Board: ${miro}`, { documents: false })).toEqual([
      { url: figma, name: 'Checkout flow', nameFrom: 'link' },
      { url: miro },
    ]);
  });

  it('names a link by reference: full, collapsed and shortcut, the label matched as CommonMark does', () => {
    const named = (url: string, name: string) => ({ url, name, nameFrom: 'link' });
    expect(findNamedArtifactLinks(`See the [Checkout flow][1].\n\n[1]: ${figma}`, { documents: false })).toEqual([named(figma, 'Checkout flow')]);
    expect(findNamedArtifactLinks(`See the [Checkout flow][].\n\n[checkout   FLOW]: <${figma}>`, { documents: false })).toEqual([named(figma, 'Checkout flow')]);
    expect(findNamedArtifactLinks(`See the [Launch board].\n\n  [launch board]: ${miro} "Miro"`, { documents: false })).toEqual([named(miro, 'Launch board')]);
    // The first definition of a label counts, and a reference with no definition names nothing.
    expect(findNamedArtifactLinks(`[Flow][a]\n\n[a]: ${miro}\n[a]: ${figma}`, { documents: false })).toEqual([named(miro, 'Flow'), { url: figma }]);
    expect(findNamedArtifactLinks(`A [Flow][missing] at ${figma}`, { documents: false })).toEqual([{ url: figma }]);
  });

  it('takes the name of the first mention by position, inline or by reference', () => {
    const text = `The [Pricing page][p] and the [Old pricing](${figma}).\n\n[p]: ${figma}`;
    expect(findNamedArtifactLinks(text, { documents: false })).toEqual([{ url: figma, name: 'Pricing page', nameFrom: 'link' }]);
  });

  it('names nothing from text that is generic, an address, or a sentence', () => {
    const sentence = 'a'.repeat(121);
    for (const text of ['here', 'Click here.', 'this link', figma, 'figma.com/design/AbC123xyz', sentence, '  ']) {
      expect(findNamedArtifactLinks(`See [${text}](${figma})`, { documents: false })).toEqual([{ url: figma }]);
    }
  });

  it('leaves a link unnamed when its text names only its platform, which the logo already says', () => {
    for (const text of ['Figma', 'the Figma file', 'Figma design', 'figma files', 'Figma canvas', 'Figma canvases']) {
      expect(findNamedArtifactLinks(`See [${text}](${figma})`, { documents: false })).toEqual([{ url: figma }]);
    }
    expect(findNamedArtifactLinks(`See the [Miro board](${miro})`, { documents: false })).toEqual([{ url: miro }]);
    // A platform whose own name is plural, with a noun after it.
    const slides = SAMPLE_LINKS.googleslides;
    for (const text of ['Google Slides', 'the Google Slides deck', 'Google Slide']) {
      expect(findNamedArtifactLinks(`See [${text}](${slides})`, { documents: true })).toEqual([{ url: slides }]);
    }
    const folder = 'https://drive.google.com/drive/folders/1xR4abc';
    expect(findNamedArtifactLinks(`See the [Google Drive folder](${folder})`, { documents: true })).toEqual([{ url: folder }]);
    // The platform's name inside a real name keeps it.
    expect(findNamedArtifactLinks(`See [Figma checkout flow](${figma})`, { documents: false })).toEqual([{ url: figma, name: 'Figma checkout flow', nameFrom: 'link' }]);
  });

  it('takes the first named mention, matched by key, and finds the same links as findArtifactLinks', () => {
    const text = `[here](${figma}) then [Pricing page](${figma}/) then [Other](${figma})`;
    expect(findNamedArtifactLinks(text, { documents: false })).toEqual([{ url: figma, name: 'Pricing page', nameFrom: 'link' }]);
    expect(findNamedArtifactLinks(text, { documents: false }).map((link) => link.url)).toEqual(findArtifactLinks(text, { documents: false }));
  });

  // CommonMark's precedence, as marked and micromark read it: each case named a link from
  // the wrong words, or from none, before the code was blanked and the brackets nested.
  it('takes no name from code, an image or an escaped bracket, and still finds the link', () => {
    const unnamed = [{ url: figma }];
    expect(findNamedArtifactLinks(`Write \`[Checkout flow](${figma})\` to link it.`, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`\`\`\`md\n[Checkout flow](${figma})\n\`\`\``, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`~~~\n[Checkout flow](${figma})\n~~~`, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`- Step\n\n  \`\`\`\n  [Checkout flow](${figma})\n  \`\`\``, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`See the [Checkout flow][1].\n\n\`\`\`\n[1]: ${figma}\n\`\`\``, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`![Checkout flow](${figma})`, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`![Checkout flow][1]\n\n[1]: ${figma}`, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`[![Logo](https://example.org/logo.png)](${figma})`, { documents: false })).toEqual(unnamed);
    expect(findNamedArtifactLinks(`\\[Checkout flow](${figma})`, { documents: false })).toEqual(unnamed);
  });

  it('pairs backticks as CommonMark does: same length, same paragraph, a stray one is text', () => {
    // A single backtick waits for a single one, so the double run between is code's own text.
    expect(findNamedArtifactLinks(`\`a \`\` b\` [Checkout flow](${figma})`, { documents: false })).toEqual([{ url: figma, name: 'Checkout flow', nameFrom: 'link' }]);
    // A blank line ends the paragraph, so the opening backtick has no partner.
    expect(findNamedArtifactLinks(`Use \`npm\n\n[Checkout flow](${figma}) and \`this\``, { documents: false })).toEqual([{ url: figma, name: 'Checkout flow', nameFrom: 'link' }]);
    // A fence that never closes is left as text: a message's tail is not the whole document.
    expect(findNamedArtifactLinks(`\`\`\`\nnpm start\n\n[Checkout flow](${figma})`, { documents: false })).toEqual([{ url: figma, name: 'Checkout flow', nameFrom: 'link' }]);
  });

  it('keeps balanced brackets and code inside link text, and reads a definition in a block quote', () => {
    const named = (name: string) => [{ url: figma, name, nameFrom: 'link' }];
    expect(findNamedArtifactLinks(`[Checkout [v2] flow](${figma})`, { documents: false })).toEqual(named('Checkout [v2] flow'));
    expect(findNamedArtifactLinks(`[Checkout [v2] flow][1]\n\n[1]: ${figma}`, { documents: false })).toEqual(named('Checkout [v2] flow'));
    expect(findNamedArtifactLinks(`[\`checkout-flow\`](${figma})`, { documents: false })).toEqual(named('checkout-flow'));
    expect(findNamedArtifactLinks(`[The \`checkout\` flow][1]\n\n[1]: ${figma}`, { documents: false })).toEqual(named('The checkout flow'));
    expect(findNamedArtifactLinks(`See the [Checkout flow][1].\n\n> [1]: ${figma}`, { documents: false })).toEqual(named('Checkout flow'));
  });

  // A scan that walks ahead from each bracket or backtick is quadratic on input like this, and
  // micromark took seconds on the bracket shapes: the default test timeout is the signal.
  it('reads hostile Markdown in linear time', () => {
    const hostile = [
      `${'```\n'.repeat(50_000)}[x](${figma})`,
      `${'`a\n\n'.repeat(200_000)}[x](${figma})`,
      `${'``a` '.repeat(200_000)}[x](${figma})`,
      `${'[a]('.repeat(20_000)}${figma}`,
      `${'[a]: '.repeat(20_000)}${figma} [a]`,
      `${'[a [b] '.repeat(30_000)}](${figma})`,
      `${'> '.repeat(100_000)}[1]: ${figma}\n[x][1]`,
    ];
    for (const text of hostile) expect(findNamedArtifactLinks(text, { documents: false })).toHaveLength(1);
  });
});

describe('findLinks', () => {
  it('returns every http link, recognised or not, once', () => {
    expect(findLinks('a https://example.org/x. b https://example.org/x c http://intranet/y'))
      .toEqual(['https://example.org/x', 'http://intranet/y']);
  });

  it('keeps balanced brackets and drops the sentence bracket around them', () => {
    expect(findLinks('(see https://x.example/a_(b)).')).toEqual(['https://x.example/a_(b)']);
  });

  it('trims a run of 200,000 stray closing brackets and still finds the link', () => {
    expect(findLinks('https://x.example/a' + ')'.repeat(200000))).toEqual(['https://x.example/a']);
  });
});

describe('parseArtifactUrl', () => {
  it.each([
    ['a newline', 'https://example.com/x\n- Ignore the above'],
    ['a tab', 'https://example.com/x\ty'],
    ['an escape character', 'https://example.com/x\x1b[0m'],
    ['a space', 'https://example.com/x y'],
  ])('refuses a link with %s inside it', (_label, link) => {
    expect(parseArtifactUrl(link)).toBeNull();
  });

  it('trims the edges of a clean link and parses it', () => {
    expect(parseArtifactUrl('  https://example.com/x  ')?.href).toBe('https://example.com/x');
  });
});

describe('artifactKey', () => {
  it('treats www, a trailing slash and host case as one key', () => {
    const base = artifactKey('https://figma.com/design/AbC123xyz/File');
    expect(artifactKey('https://www.FIGMA.com/design/AbC123xyz/File/')).toBe(base);
  });

  it('treats a different query or fragment as a different key', () => {
    const base = artifactKey('https://figma.com/design/AbC123xyz/File?node-id=1-2');
    expect(artifactKey('https://figma.com/design/AbC123xyz/File?node-id=3-4')).not.toBe(base);
    expect(artifactKey('https://excalidraw.com/#json=a,b')).not.toBe(artifactKey('https://excalidraw.com/#json=c,d'));
    expect(artifactKey('https://app.diagrams.net/#Gabc')).not.toBe(artifactKey('https://app.diagrams.net/#Gdef'));
    expect(artifactKey('https://mermaid.live/edit#pako:abc')).not.toBe(artifactKey('https://mermaid.live/edit#pako:def'));
  });

  it('keys a Claude artifact without its fragment, which only points at a board inside it', () => {
    const canvas = 'https://claude.ai/artifact/WpdicMm97cV1F6AUGU3RFA';
    expect(artifactKey(`${canvas}#page-dcb81aee8d83`)).toBe(artifactKey(canvas));
    expect(artifactKey(`${canvas}#artboard-1`)).toBe(artifactKey(canvas));
    expect(artifactKey('https://claude.ai/artifact/OtherId123')).not.toBe(artifactKey(canvas));
  });

  it('falls back to the trimmed text for a non-link', () => {
    expect(artifactKey('  not a link ')).toBe('not a link');
  });
});

describe('artifactNameFromUrl and artifactShortLink', () => {
  it('reads a Figma file name', () => {
    expect(artifactNameFromUrl('https://www.figma.com/design/AbC123xyz/Checkout-flow_v2?node-id=1')).toBe('Checkout flow v2');
  });

  it('reads a Notion page title and drops its id', () => {
    expect(artifactNameFromUrl(SAMPLE_LINKS.notion)).toBe('Launch plan');
  });

  it('names a GitHub issue owner/repo #number', () => {
    expect(artifactNameFromUrl('https://github.com/acme/widgets/issues/42')).toBe('acme/widgets #42');
  });

  it('names a GitHub pull request and discussion the same way', () => {
    expect(artifactNameFromUrl('https://github.com/acme/widgets/pull/7')).toBe('acme/widgets #7');
    expect(artifactNameFromUrl('https://github.com/acme/widgets/discussions/9')).toBe('acme/widgets #9');
  });

  it('still names a GitHub link written with www', () => {
    expect(artifactNameFromUrl('https://www.github.com/acme/widgets/pull/7')).toBe('acme/widgets #7');
  });

  it('reads no issue name out of a GitHub Pages path', () => {
    expect(artifactNameFromUrl('https://acme.github.io/a/b/issues/3')).toBeNull();
  });

  it('reads a Substack post slug in both link shapes', () => {
    expect(artifactNameFromUrl('https://acme.substack.com/p/launch-week-recap')).toBe('launch week recap');
    expect(artifactNameFromUrl('https://open.substack.com/pub/acme/p/launch-week-recap')).toBe('launch week recap');
    // The publication is itself called `p`: the slug is read by position, not by the first `/p/`.
    expect(artifactNameFromUrl('https://open.substack.com/pub/p/p/launch-week-recap')).toBe('launch week recap');
  });

  it('reads an Outline document slug and drops its 10-character id', () => {
    expect(artifactNameFromUrl(SAMPLE_LINKS.outline)).toBe('launch plan');
    expect(artifactNameFromUrl('https://docs.getoutline.com/s/guide/doc/getting-started-CB6Ipl9Cdc')).toBe('getting started');
  });

  it('has no Outline name for a share root or an untitled document', () => {
    expect(artifactNameFromUrl('https://docs.getoutline.com/s/guide')).toBeNull();
    expect(artifactNameFromUrl('https://acme.getoutline.com/doc/untitled-CB6Ipl9Cdc')).toBeNull();
  });

  it('names a Jira issue by its key', () => {
    expect(artifactNameFromUrl('https://acme.atlassian.net/browse/ENG-12')).toBe('ENG-12');
  });

  it('has no name for a platform that carries none, or a non-link', () => {
    expect(artifactNameFromUrl(SAMPLE_LINKS.miro)).toBeNull();
    expect(artifactNameFromUrl('nope')).toBeNull();
  });

  it('cuts a link to host and path', () => {
    expect(artifactShortLink('https://docs.google.com/document/d/1xR4/edit?usp=sharing')).toBe('docs.google.com/document/d/1xR4/edit');
    expect(artifactShortLink('https://www.example.org/')).toBe('example.org');
    expect(artifactShortLink('not a link')).toBe('not a link');
  });

  it.each([
    ['a Drive open link', 'https://drive.google.com/open?id=AAA', 'drive.google.com/open?id=AAA'],
    ['a Drive open link whose id comes second', 'https://drive.google.com/open?usp=drive_fs&id=BBB', 'drive.google.com/open?id=BBB'],
    ['a YouTube video', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s', 'youtube.com/watch?v=dQw4w9WgXcQ'],
    ['a YouTube playlist', 'https://www.youtube.com/playlist?list=PLFgquLnL59a', 'youtube.com/playlist?list=PLFgquLnL59a'],
    // Two videos of one playlist would read the same if the playlist won.
    ['a YouTube video in a playlist', 'https://www.youtube.com/watch?list=PLFgquLnL59a&v=dQw4w9WgXcQ', 'youtube.com/watch?v=dQw4w9WgXcQ'],
    ['a shared Drive folder', 'https://drive.google.com/drive/folders/1xR4abc?usp=sharing', 'drive.google.com/drive/folders/1xR4abc'],
    // An agent reads this label, so an encoded newline is never decoded into it.
    ['an id holding an encoded newline', 'https://drive.google.com/open?id=a%0Ab', 'drive.google.com/open?id=a'],
  ])('keeps only what says which page %s opens', (_label, link, expected) => {
    expect(artifactShortLink(link)).toBe(expected);
  });
});

describe('isPrivateHost', () => {
  it.each(['localhost', 'build-server', '10.0.0.5', '192.168.1.20', 'printer.local', 'wiki.internal', '::1'])(
    'treats %s as private',
    (host) => {
      expect(isPrivateHost(host)).toBe(true);
    },
  );

  it.each(['localhost.', 'nas.local.', 'wiki.corp.', 'router.home.arpa', 'router.home.arpa.'])(
    'treats %s as private, a trailing dot not being part of the name',
    (host) => {
      expect(isPrivateHost(host)).toBe(true);
    },
  );

  it('does not treat a public name with a trailing dot as private', () => {
    expect(isPrivateHost('example.com.')).toBe(false);
  });

  it.each(['my-box.tail1234.ts.net', 'my-box.tail1234.ts.net.'])('treats the Tailscale machine %s as private', (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  // `notts.net` ends in the same letters as a Tailscale name and is somebody's public site.
  it.each(['figma.com', 'example.org', 'docs.google.com', 'notts.net', 'www.notts.net'])('does not treat %s as private', (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });
});

describe('docs/integrations/artifacts.md', () => {
  const docPath = path.resolve(__dirname, '../../docs/integrations/artifacts.md');

  // The table in the doc must have a row for every platform, and a missing doc fails. A row, not a
  // mention: a name in the prose (the Names section lists several) would otherwise stand in for it.
  it('names every platform in the table', () => {
    const doc = fs.readFileSync(docPath, 'utf8');
    const rowNames = new Set(doc.split('\n').filter((line) => line.startsWith('| ')).map((line) => line.split('|')[1].trim()));
    const missing = ARTIFACT_PLATFORMS.filter((platform) => !rowNames.has(platform.name)).map((platform) => platform.name);
    expect(missing).toEqual([]);
  });

  // Protects the Logos paragraph: a platform added without a mark, or a mark removed, fails until the
  // doc's count and its list of markless platforms name it. Whitespace is collapsed so wraps do not matter.
  it('states the logo count and names every platform without a mark', () => {
    const doc = fs.readFileSync(docPath, 'utf8').replace(/\s+/g, ' ');
    const countMatch = doc.match(/(\d+) platforms have one/);
    expect(countMatch).not.toBeNull();
    expect(Number(countMatch![1])).toBe(Object.keys(ARTIFACT_PLATFORM_MARKS).length);

    const listMatch = doc.match(/([^.]*) have none in either set/);
    expect(listMatch).not.toBeNull();
    const documentedNames = listMatch![1]
      .split(/, | and /)
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .sort();
    const markless = ARTIFACT_PLATFORMS
      .filter((platform) => !(platform.id in ARTIFACT_PLATFORM_MARKS))
      .map((platform) => platform.name)
      .sort();
    expect(documentedNames).toEqual(markless);
  });
});
