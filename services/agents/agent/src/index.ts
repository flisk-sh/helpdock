import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { AnswerCache, aiConfig, answerMessages, callWorkersAi, DailyCap, finishAnswer, pickPassages, redactSecrets } from './ai-answer';
import { aboutFromReadme, aiPrompt, type Answer, extractiveAnswer, type LinkFor, summarize } from './docs';
import { renderMarkdown } from '@flisk-sh/md2html';
import { docPriority, githubAnchor, htmlToMarkdown, normalizeMarkdown, parseRepoPath, type RepoRef, repoBase } from './github';
import { clientIp, isAdmin, parseProxyMode, RateLimiter, readCorsHeaders, securityHeaders } from './guard';
import { localizeLinks, pageHref } from './links';
import { handleMcp } from './mcp';
import { SERVER_CARD_PATHS, serverCardJson } from './server-card';
import { BusyError, IndexNotReady, leadOf, RepoCache, type RepoEntry, repoLink } from './repos';
import { seedPages } from './seed-docs.generated';
import type { Checkpoint, DocStore, SessionStore } from './store';
import { createPostgresStores } from './store-postgres';
import { createSqliteStores } from './store-sqlite';
import { ASSET_FILES, docsTitle, llmsTxt, robotsTxt, securityTxt, sitemapXml, webManifest } from './seo';
import { centerPage, centerPageFor, EXAMPLE_REPOS, indexable, landingPage } from './ui';
import { VIDEO } from './video.generated';

// Contract with Flisk (see docs/agents/ai-agents.md):
//   AGENT_DURABILITY  postgres
//   DATABASE_URL      Postgres connection string injected by Flisk. Without it, Helpdock uses Bun's built-in SQLite
//                     (HELPDOCK_SQLITE_PATH, default :memory:), so an online deploy needs no database or account
//   PORT              port to listen on
// Helpdock settings:
//   HELPDOCK_DOCS_DIR Markdown folder loaded on first start when help_docs is empty; without it, the pages packed
//                     from seed-docs/ into src/seed-docs.generated.ts are loaded
// Online use:
//   HELPDOCK_ADMIN_TOKEN    bearer token for POST /docs. Without it, POST /docs is open in development (the MCP
//                           add_doc tool uses it) and off when NODE_ENV=production
//   HELPDOCK_PROXY          none (default), last-forwarded (Render) or cloudflare: where the client address comes
//                           from, so rate limits key on the real visitor (see parseProxyMode in guard.ts)
//   HELPDOCK_TURNS_PER_HOUR questions per client address per hour (default 60)
//   HELPDOCK_PUBLIC_URL     the site's public address, named in the prompt visitors take to their own AI
//   HELPDOCK_REPOS          1: serve a help center for any public GitHub repository at /owner/repo, and a landing
//                           page at / ("replace github.com with helpdock.flisk.si"). Off: / is this help center
//   HELPDOCK_REPO_BUILDS_PER_HOUR new repositories one client address may have built per hour (default 10)
//   HELPDOCK_AI_ACCOUNT, HELPDOCK_AI_TOKEN  a Cloudflare account id and an API token allowed to run Workers AI. With
//                           both, POST <help center>/answer writes an answer from the passages (see ai-answer.ts).
//                           Without them Helpdock calls no model
//   HELPDOCK_AI_REPOS       owner/repo help centers that may use it (default flisk-sh/flisk)
//   HELPDOCK_AI_MODEL       Workers AI model (default @cf/qwen/qwen2.5-coder-32b-instruct)
//   HELPDOCK_AI_PER_DAY     model calls a day for everyone together (default 15); HELPDOCK_AI_PER_HOUR per visitor (10)
//   HELPDOCK_PREWARM        comma-separated owner/repo list built at start, so the landing page's examples open at
//                           once (default: the examples on the landing page)
// /health: the process is alive. /ready: the checkpoint store is reachable. Idle is healthy, so /health never checks the store.

const PORT = Number(process.env.PORT || 3000);
const DRAIN_TIMEOUT_MS = 10_000;

const DOCS_DIR = process.env.HELPDOCK_DOCS_DIR;
const ADMIN_TOKEN = process.env.HELPDOCK_ADMIN_TOKEN || undefined;
const PROXY_MODE = parseProxyMode(process.env.HELPDOCK_PROXY);
const MAX_QUESTION_CHARS = 500;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_DOC_BYTES = 2 * 1024 * 1024;
const turnLimit = new RateLimiter(Number(process.env.HELPDOCK_TURNS_PER_HOUR || 60), 60 * 60 * 1000);
const readLimit = new RateLimiter(300, 60 * 1000);
const REPOS = process.env.HELPDOCK_REPOS === '1';
const buildLimit = new RateLimiter(Number(process.env.HELPDOCK_REPO_BUILDS_PER_HOUR || 10), 60 * 60 * 1000);
const repos = new RepoCache();
const AI = aiConfig(process.env);
const aiDaily = new DailyCap(AI?.perDay ?? 0);
const aiVisitorLimit = new RateLimiter(AI?.perVisitorPerHour ?? 0, 60 * 60 * 1000);
type AiResult = {
  answer: string | null;
  notCovered: boolean;
  dropped: number;
  model: string;
  sources: Array<{ n: number; source: string; section: string; title: string; url?: string; page?: string }>;
};
const aiCache = new AnswerCache<AiResult>();
const centerHeaders = securityHeaders(centerPage);
const landingHeaders = securityHeaders(landingPage);
const PRODUCTION = process.env.NODE_ENV === 'production';
// A session keeps its last 100 messages, so one long-lived visitor cannot grow a row without bound.
const MAX_SESSION_MESSAGES = 100;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const { store, docs } = process.env.DATABASE_URL
  ? createPostgresStores(process.env.DATABASE_URL)
  : createSqliteStores(process.env.HELPDOCK_SQLITE_PATH || ':memory:');
const DURABILITY = store.kind;

// The pages to load on a first start: the HELPDOCK_DOCS_DIR folder when set, else the packed starter pages.
async function seedSource(): Promise<{ from: string; pages: Record<string, string> }> {
  if (!DOCS_DIR) return { from: 'the packed seed-docs', pages: seedPages };
  const files = (await readdir(DOCS_DIR)).filter((f) => f.endsWith('.md'));
  const pages: Record<string, string> = {};
  for (const f of files) pages[f] = await readFile(join(DOCS_DIR, f), 'utf8');
  return { from: DOCS_DIR, pages };
}

// Load the seed pages into an empty table: once for Postgres, on every start for the in-memory SQLite. Retries while
// Postgres is still coming up.
async function seedDocs(): Promise<void> {
  let source: { from: string; pages: Record<string, string> };
  try {
    source = await seedSource();
  } catch (err) {
    console.error(`[agent] cannot read HELPDOCK_DOCS_DIR ${DOCS_DIR}; add pages with POST /docs`, err);
    return;
  }
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      if ((await docs.count()) > 0) return;
      let sections = 0;
      for (const [name, markdown] of Object.entries(source.pages)) sections += await docs.upsert(name, markdown);
      console.log(`[agent] seeded ${sections} sections from ${Object.keys(source.pages).length} pages (${source.from})`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  console.error('[agent] gave up seeding docs: help_docs is unreachable');
}

// One help center: the root docs (this deployment's own pages) or a GitHub repository's.
interface Workspace {
  docs: DocStore;
  store: SessionStore;
  /** "Flisk docs" or "owner/repo", for the page and the MCP tools. */
  label: string;
  /** The path the help center lives at: "/" or "/owner/repo/". */
  base: string;
  /** Only the root docs take new pages (POST /docs, admin only). */
  writable: boolean;
  link?: LinkFor;
  repo?: RepoEntry;
}

const rootWorkspace: Workspace = { docs, store, label: process.env.HELPDOCK_LABEL || 'Flisk docs', base: '/', writable: true };

// A turn: search the docs and answer with the best passages, each cited. No model and no outside API: the reply
// is built from the docs alone, so the same question always gets the same answer.
async function runTurn(ws: Workspace, input: string, site: string): Promise<Answer & { prompt: string }> {
  const answer = extractiveAnswer(input, await ws.docs.search(input, 10), ws.link, htmlToMarkdown, pageLinkFor(ws, site));
  // Each source also comes as HTML (md2html: sanitized, links and images resolved against the file on GitHub), with
  // links to other pages of the help center kept inside it.
  const sources = answer.sources.map((src) => ({ ...src, html: localize(ws, renderMarkdown(src.excerpt, { baseUrl: src.url, headingIds: false })) }));
  return { ...answer, sources, prompt: aiPrompt(input, answer.sources, site + ws.base.slice(1)) };
}

/** A hit's page inside this help center (not on GitHub), at its section: https://…/owner/repo/#page=docs%2Fci.md. */
function pageLinkFor(ws: Workspace, site: string): LinkFor {
  const home = site + (ws.repo ? ws.base.slice(1) : REPOS ? 'docs/' : '');
  return (hit) => home + pageHref(hit.source, hit.section ? githubAnchor(hit.section) : '');
}

/** Links in rendered HTML to pages of the same repository point at those pages here (see links.ts). */
function localize(ws: Workspace, html: string): string {
  const entry = ws.repo;
  if (!entry) return html;
  return localizeLinks(html, entry.ref, (path) => entry.paths.some((p) => p.path === path));
}

// The public address of the site, for the prompt that visitors take to their own AI and the MCP address the page
// shows. HELPDOCK_PUBLIC_URL when set, else the request's own host.
function siteUrl(req: IncomingMessage): string {
  if (process.env.HELPDOCK_PUBLIC_URL) return process.env.HELPDOCK_PUBLIC_URL.replace(/\/?$/, '/');
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host ?? 'localhost'}/`;
}

let draining = false;
let inFlight = 0;

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const tooLarge = new HttpError(413, `body is over ${maxBytes} bytes`);
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge;
  // Read to the end even past the limit (keeping nothing): Bun's node:http drops the reply to a request whose body
  // was left half read, and the client would see an empty 200 instead of the 413.
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= maxBytes) chunks.push(chunk as Buffer);
  }
  if (size > maxBytes) throw tooLarge;
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, 'body is not JSON');
  }
}

function tooMany(res: ServerResponse, retryAfter: number) {
  res.setHeader('retry-after', String(retryAfter));
  return sendJson(res, 429, { error: 'too many requests', retryAfter });
}

function canWriteDocs(req: IncomingMessage): boolean {
  if (ADMIN_TOKEN) return isAdmin(req.headers.authorization, ADMIN_TOKEN);
  return !PRODUCTION;
}

// The page list with priorities and summaries, built once per index and kept until the index changes (a summary per
// page is real work: 470 of them took 2.7 s per request on a 0.1 CPU instance). Keyed by the store, checked by count.
// The key also says whether the list came from a complete index: a repository's list without one has titles from file
// names, and must not stay cached once the index brings the real titles (the page count is the same either way).
const pageLists = new WeakMap<DocStore, { key: string; list: { pages: unknown[]; groups: string[]; questions: string[] } }>();
async function pageList(docs: DocStore, repo?: RepoEntry) {
  const count = await docs.count();
  const key = repo ? `${count}:${repo.index && !repo.index.adding ? 'index' : 'list'}:${repo.builtAt}` : String(count);
  const cached = pageLists.get(docs);
  if (cached && cached.key === key) return cached.list;
  const scope = repo?.ref.scope;
  const pages = (await docs.pages()).map(({ lead, ...p }) => {
    // Inside a folder of a repository, pages are shown and ranked by their path from that folder.
    const rel = scope && p.source.startsWith(`${scope}/`) ? p.source.slice(scope.length + 1) : p.source;
    // The repository's .helpdock.json: its groups and their order, and its "Start here" pages.
    const placed = repo?.placement.get(p.source);
    const start = repo ? repo.start.indexOf(p.source) + 1 : 0;
    return {
      ...p,
      rel,
      // Inside a folder everything is documentation, whether or not its path says so.
      priority: docPriority(scope ? `docs/${rel}` : rel),
      summary: summarize(lead ?? ''),
      ...(placed ? { group: repo?.groups[placed.group], order: placed.order } : {}),
      ...(start ? { start } : {}),
    };
  });
  const list = { pages, groups: repo?.groups ?? [], questions: repo?.questions ?? [] };
  pageLists.set(docs, { key, list });
  return list;
}

// Rendered pages, kept per index: a long README (36 sections, 132 images) took 1.5 s to render on 0.1 CPU. Least
// recently used pages go past 300, and a changed index (new count) renders again.
const renderedPages = new Map<string, { docs: DocStore; count: number; page: unknown }>();
async function renderedPage(ws: Workspace, source: string) {
  const key = `${ws.base}\u0000${source}`;
  const count = await ws.docs.count();
  const hit = renderedPages.get(key);
  if (hit && hit.docs === ws.docs && hit.count === count) {
    renderedPages.delete(key);
    renderedPages.set(key, hit);
    return hit.page;
  }
  const found = await ws.docs.page(source);
  if (!found) return null;
  const url = ws.link?.({ source, section: '' } as never);
  const sections = found.sections.map((sec) => ({ ...sec, html: localize(ws, renderMarkdown(sec.body, { baseUrl: url, headingIds: false })) }));
  const page = { ...found, sections, url };
  renderedPages.set(key, { docs: ws.docs, count, page });
  if (renderedPages.size > 300) renderedPages.delete(renderedPages.keys().next().value as string);
  return page;
}

/** A repository's help center, with its own title, description and canonical address for search and link previews. */
function repoPage(ref: RepoRef): string {
  const name = `${ref.owner}/${ref.repo}`;
  const path = ref.scope ? `${name}/tree/${encodeURIComponent(ref.branch ?? 'main')}/${ref.scope}/` : `${name}/`;
  return centerPageFor({
    path,
    title: docsTitle(repoLabel(ref)),
    description: `Search, browse and ask the ${name} docs from GitHub, with answers quoted from the exact page. Also an MCP server for your AI.`.slice(0, 160),
    noindex: !indexable(path),
  });
}

// The day this server started, for sitemap.xml's lastmod.
const STARTED_ON = new Date().toISOString().slice(0, 10);

/** robots.txt, sitemap.xml, llms.txt, the MCP Server Card, the manifest, security.txt and the icons; false when the path is none of them. */
function serveSiteFile(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const base = siteUrl(req).replace(/\/$/, '');
  const asset = ASSET_FILES.get(pathname);
  const text: Record<string, [string, () => string]> = {
    '/robots.txt': ['text/plain; charset=utf-8', () => robotsTxt(base)],
    '/sitemap.xml': ['application/xml; charset=utf-8', () => sitemapXml(base, ['', ...(REPOS ? EXAMPLE_REPOS.map((r) => `${r}/`) : [])], STARTED_ON)],
    '/llms.txt': ['text/plain; charset=utf-8', () => llmsTxt(base, REPOS ? EXAMPLE_REPOS : [])],
    '/site.webmanifest': ['application/manifest+json', () => webManifest()],
    '/.well-known/security.txt': ['text/plain; charset=utf-8', () => securityTxt(base)],
    // The card of the root /mcp, so an agent finds the MCP server from /.well-known without being told.
    ...Object.fromEntries(SERVER_CARD_PATHS.map((p): [string, [string, () => string]] => [p, ['application/json; charset=utf-8', () => serverCardJson(base, rootWorkspace.label)]])),
  };
  const video = VIDEO[pathname.slice(1)];
  if (video) {
    sendBytes(req, res, Buffer.from(video.base64, 'base64'), video.type);
    return true;
  }
  if (!asset && !(pathname in text)) return false;
  res.statusCode = 200;
  res.setHeader('content-type', asset ? asset.type : text[pathname][0]);
  res.setHeader('cache-control', asset ? 'public, max-age=604800' : 'public, max-age=3600');
  res.end(req.method === 'HEAD' ? undefined : asset ? asset.body : text[pathname][1]());
  return true;
}

/** The how-it-works clip and its poster. Safari plays a video only from a server that answers byte ranges. */
function sendBytes(req: IncomingMessage, res: ServerResponse, body: Buffer, type: string) {
  res.setHeader('content-type', type);
  res.setHeader('cache-control', 'public, max-age=604800');
  res.setHeader('accept-ranges', 'bytes');
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  let start = 0;
  let end = body.length - 1;
  if (range && (range[1] !== '' || range[2] !== '')) {
    start = range[1] === '' ? body.length - Number(range[2]) : Number(range[1]);
    if (range[1] !== '' && range[2] !== '') end = Math.min(Number(range[2]), body.length - 1);
    if (start < 0 || start > end) {
      res.statusCode = 416;
      res.setHeader('content-range', `bytes */${body.length}`);
      return res.end();
    }
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${body.length}`);
  } else res.statusCode = 200;
  res.setHeader('content-length', String(end - start + 1));
  return res.end(req.method === 'HEAD' ? undefined : body.subarray(start, end + 1));
}

function sendPage(req: IncomingMessage, res: ServerResponse, html: string, headers: Record<string, string>) {
  res.statusCode = 200;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'public, max-age=300');
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  return res.end(req.method === 'HEAD' ? undefined : html);
}

/** CORS on the read-only routes (see readCorsHeaders); true when it answered a preflight. */
function allowReadCors(req: IncomingMessage, res: ServerResponse, sub: string): boolean {
  const cors = readCorsHeaders(sub, req.method);
  if (!cors) return false;
  for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
  if (req.method !== 'OPTIONS') return false;
  res.statusCode = 204;
  res.end();
  return true;
}

function validSession(req: IncomingMessage): string | null {
  const id = String(req.headers['x-session-id'] ?? '');
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null;
}

/** "owner/repo", or "owner/repo › terraform/v1.17.x" for a folder of it (the last two segments of the scope). */
function repoLabel(ref: RepoRef): string {
  const tail = ref.scope ? ref.scope.replace(/\/docs$/, '').split('/').slice(-2).join('/') : '';
  return `${ref.owner}/${ref.repo}${tail ? ` › ${tail}` : ''}`;
}

function repoStatus(entry: RepoEntry, site: string) {
  const { owner, repo, scope } = entry.ref;
  return {
    kind: 'repo',
    label: repoLabel(entry.ref),
    scope: scope ?? '',
    // Listing a new commit while the last one is served: the help center stays usable and reloads its list after.
    status: entry.status === 'ready' && !entry.stores ? 'error' : entry.status === 'building' && entry.stores ? 'ready' : entry.status,
    refreshing: entry.status === 'building' && !!entry.stores,
    error: entry.error,
    notFound: entry.notFound,
    github: `https://github.com/${owner}/${repo}${scope ? `/tree/HEAD/${scope}` : ''}`,
    sha: entry.sha,
    files: entry.files,
    sections: entry.sections,
    truncated: entry.truncated,
    indexed: entry.indexed,
    indexing: entry.indexing,
    queued: entry.queued,
    progress: entry.progress,
    mcpUrl: `${site}${repoBase(entry.ref).slice(1)}mcp`,
  };
}

/** The repository's workspace once its index is ready, waiting up to `waitMs` for a build in progress. */
async function repoWorkspace(entry: RepoEntry, waitMs: number): Promise<Workspace | null> {
  if (entry.status === 'building' && !entry.stores) {
    await Promise.race([entry.ready, new Promise((r) => setTimeout(r, waitMs))]);
  }
  if (!entry.stores) return null;
  return {
    ...entry.stores,
    label: repoLabel(entry.ref),
    base: repoBase(entry.ref),
    writable: false,
    link: repoLink(entry),
    repo: entry,
  };
}

// The routes of one help center, below its base path.
async function serveWorkspace(ws: Workspace, sub: string, req: IncomingMessage, res: ServerResponse, url: URL, ip: string) {
  const site = siteUrl(req);

  if (sub === 'status' && req.method === 'GET') {
    if (ws.repo) return sendJson(res, 200, repoStatus(ws.repo, site));
    return sendJson(res, 200, { kind: 'docs', label: ws.label, status: 'ready', mcpUrl: `${site}mcp`, sections: await ws.docs.count() });
  }

  // One page's lead sentence, for the "Start here" cards of a repository whose pages are not indexed.
  if (sub === 'lead' && req.method === 'GET') {
    const wait = readLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const page = await renderedPage(ws, url.searchParams.get('source') ?? '');
    res.setHeader('cache-control', 'public, max-age=3600');
    const found = page as { title?: string; sections: Array<{ body: string }> } | null;
    return sendJson(res, 200, { lead: found ? leadOf(found) : '', title: found?.title ?? '' });
  }

  if (sub === 'pages' && req.method === 'GET') {
    res.setHeader('cache-control', 'public, max-age=60');
    return sendJson(res, 200, await pageList(ws.docs, ws.repo));
  }

  if (sub === 'page' && req.method === 'GET') {
    // A page not rendered lately is fetched from GitHub and rendered: limited like /lead, which does the same work.
    const wait = readLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const source = url.searchParams.get('source') ?? '';
    const rendered = source ? await renderedPage(ws, source) : null;
    if (!rendered) return sendJson(res, 404, { error: 'no such page' });
    res.setHeader('cache-control', 'public, max-age=60');
    return sendJson(res, 200, rendered);
  }

  if (sub === 'search' && req.method === 'GET') {
    const wait = readLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const q = (url.searchParams.get('q') ?? '').slice(0, MAX_QUESTION_CHARS);
    if (!q.trim()) return sendJson(res, 400, { error: 'q is required' });
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 5, 1), 20);
    const page = pageLinkFor(ws, site);
    const hits = (await ws.docs.search(q, limit)).map(({ body: _body, ...h }) => ({ ...h, url: ws.link?.(h), page: page(h) }));
    return sendJson(res, 200, { query: q, hits });
  }

  // Add or replace one page: { "source": "billing.md", "markdown": "# Billing ..." }.
  if (sub === 'docs' && req.method === 'POST' && ws.writable) {
    if (!canWriteDocs(req)) return sendJson(res, 403, { error: 'adding pages needs the admin token' });
    const body = await readJson(req, MAX_DOC_BYTES);
    const source = String(body.source ?? '').trim();
    if (!source || source.length > 512 || typeof body.markdown !== 'string') {
      return sendJson(res, 400, { error: 'source and markdown are required' });
    }
    return sendJson(res, 200, { source, sections: await ws.docs.upsert(source, body.markdown) });
  }

  // A written answer from the passages, when this deployment has a Workers AI key and the help center is allowed one.
  // Public like /mcp: flisk.sh/docs calls it from the browser. The question is not stored.
  if (sub === 'answer') {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }
    const repoKey = ws.repo ? `${ws.repo.ref.owner}/${ws.repo.ref.repo}`.toLowerCase() : '';
    const on = Boolean(AI && repoKey && AI.repos.includes(repoKey));
    // GET says whether this help center answers, so a page shows its button only then. 200 either way: a page that
    // asks on every load should not log an error in the visitor's console.
    if (req.method === 'GET') {
      res.setHeader('cache-control', 'public, max-age=300');
      return sendJson(res, 200, { available: on && aiDaily.remaining() > 0 });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'GET or POST' });
    if (!AI || !on) return sendJson(res, 404, { error: 'AI answers are off for this help center', available: false });
    const body = await readJson(req);
    const question = redactSecrets(String(body.question ?? '').trim().slice(0, MAX_QUESTION_CHARS));
    if (question.length < 2) return sendJson(res, 400, { error: 'question is required' });
    const cacheKey = AnswerCache.key(ws.base, question);
    const cached = aiCache.get(cacheKey);
    if (cached) return sendJson(res, 200, { ...cached, cached: true, available: true });
    const wait = aiVisitorLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const passages = pickPassages(await ws.docs.search(question, 24));
    const page = pageLinkFor(ws, site);
    const sources = passages.map((h, i) => ({ n: i + 1, source: h.source, section: h.section, title: h.title, url: ws.link?.(h), page: page(h) }));
    if (passages.length === 0) return sendJson(res, 200, { answer: null, notCovered: true, dropped: 0, model: AI.model, sources, available: true });
    if (!aiDaily.take()) return sendJson(res, 503, { error: "Today's AI answers are used up. The passages above still answer.", available: false });
    let reply: string;
    try {
      reply = await callWorkersAi(AI, answerMessages(question, passages));
    } catch (err) {
      console.error('[answer] model call failed:', (err as Error).message);
      return sendJson(res, 502, { error: 'The AI answer is unavailable right now.', available: false });
    }
    const finished = finishAnswer(reply, passages.map((p) => `${p.title}\n${p.section}\n${p.body ?? ''}`));
    const result: AiResult = { answer: finished.text, notCovered: finished.notCovered, dropped: finished.dropped, model: AI.model, sources };
    aiCache.set(cacheKey, result);
    // Counts only: never the question or the answer.
    console.log(`[answer] ${repoKey}: shown=${finished.text !== null} notCovered=${finished.notCovered} dropped=${finished.dropped} left=${aiDaily.remaining()}`);
    return sendJson(res, 200, { ...result, available: true });
  }

  // Public, read-only MCP for the visitor's own AI. Stateless Streamable HTTP: POST only.
  if (sub === 'mcp') {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, accept, mcp-protocol-version');
    res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
    }
    const wait = readLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const body = await readJson(req);
    return handleMcp(req, res, body, {
      name: ws.label,
      search: (q, limit) => ws.docs.search(q.slice(0, MAX_QUESTION_CHARS), limit),
      link: ws.link,
      page: pageLinkFor(ws, site),
    });
  }

  // Session routing: the session id comes from the x-session-id header, so several instances of one agent can
  // share a Traefik route and each session still reaches its own checkpoint.
  if (sub === 'turn' && req.method === 'POST') {
    if (draining) return sendJson(res, 503, { error: 'draining' });
    const sessionId = validSession(req);
    if (!sessionId) return sendJson(res, 400, { error: 'x-session-id header is required (1-128 letters, digits, - or _)' });
    const body = await readJson(req);
    const input = String(body.input ?? '').trim();
    if (!input) return sendJson(res, 400, { error: 'input is required' });
    if (input.length > MAX_QUESTION_CHARS) return sendJson(res, 400, { error: `input is over ${MAX_QUESTION_CHARS} characters` });
    const wait = turnLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const checkpoint: Checkpoint = await ws.store.load(sessionId);
    checkpoint.messages.push({ role: 'user', content: input, at: new Date().toISOString() });
    const { reply, sources, prompt } = await runTurn(ws, input, site);
    checkpoint.messages.push({ role: 'agent', content: reply, sources, at: new Date().toISOString() });
    checkpoint.messages = checkpoint.messages.slice(-MAX_SESSION_MESSAGES);
    await ws.store.save(checkpoint);
    return sendJson(res, 200, { sessionId, reply, sources, prompt, turns: Math.ceil(checkpoint.messages.length / 2) });
  }

  if (sub === 'session' && req.method === 'GET') {
    const sessionId = validSession(req);
    if (!sessionId) return sendJson(res, 400, { error: 'x-session-id header is required' });
    const checkpoint = await ws.store.load(sessionId);
    return sendJson(res, 200, { sessionId, turns: checkpoint.messages.length / 2, messages: checkpoint.messages });
  }

  return sendJson(res, 404, { error: 'not_found' });
}

// The README, straight from raw.githubusercontent.com (no API, no limit), rendered at once: what a visitor reads while
// the search index builds. Kept per repository for ten minutes.
const readmes = new Map<string, { at: number; body: { source: string; url: string; html: string } }>();
async function readme(ref: RepoRef) {
  const key = `${ref.owner}/${ref.repo}/${ref.scope ?? ''}`.toLowerCase();
  const hit = readmes.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.body;
  // A folder's own front page; the repository's README only for the whole repository.
  const names = ref.scope
    ? ['README.md', 'index.md', 'index.mdx', 'README.mdx', 'README.rst', 'index.rst', 'index.txt'].map((n) => `${ref.scope}/${n}`)
    : ['README.md', 'readme.md', 'Readme.md', 'README.mdx', 'README.rst', 'docs/README.md', 'docs/index.md'];
  for (const name of names) {
    const res = await fetch(`https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/HEAD/${name.split('/').map(encodeURIComponent).join('/')}`, {
      headers: { 'user-agent': 'helpdock' },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!res?.ok) continue;
    const url = `https://github.com/${ref.owner}/${ref.repo}/blob/HEAD/${name}`;
    const markdown = normalizeMarkdown(name, (await res.text()).slice(0, 512 * 1024));
    const body = { source: name, url, html: renderMarkdown(markdown, { baseUrl: url }) };
    readmes.set(key, { at: Date.now(), body });
    if (readmes.size > 200) readmes.delete(readmes.keys().next().value as string);
    return body;
  }
  return null;
}

async function serveRepo(ref: RepoRef & { rest: string }, req: IncomingMessage, res: ServerResponse, url: URL, ip: string) {
  // /owner/repo → /owner/repo/, so the page's relative API paths resolve below the repository.
  if (ref.rest === '' && !url.pathname.endsWith('/')) {
    res.statusCode = 308;
    res.setHeader('location', `${ref.scope ? url.pathname : `/${ref.owner}/${ref.repo}`}/${url.search}`);
    return res.end();
  }
  const sub = ref.rest.replace(/^\//, '').replace(/\/$/, '');
  if (allowReadCors(req, res, sub)) return;
  if (sub === 'readme' && req.method === 'GET') {
    const wait = readLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const body = await readme(ref);
    if (!body) return sendJson(res, 404, { error: 'no README' });
    res.setHeader('cache-control', 'public, max-age=300');
    return sendJson(res, 200, body);
  }
  // One line on what the project is, from the repository's README (not the folder's), for the top of the help center.
  if (sub === 'about' && req.method === 'GET') {
    const wait = readLimit.hit(ip);
    if (wait) return tooMany(res, wait);
    const body = await readme({ ...ref, scope: undefined });
    res.setHeader('cache-control', 'public, max-age=600');
    return sendJson(res, 200, { about: body ? aboutFromReadme(body.html, ref.repo) : '' });
  }
  let entry: RepoEntry;
  try {
    entry = repos.get(ref, () => buildLimit.hit(ip) === 0);
  } catch (err) {
    if (!(err instanceof BusyError)) throw err;
    if (sub === '' && (req.method === 'GET' || req.method === 'HEAD')) return sendPage(req, res, repoPage(ref), centerHeaders);
    res.setHeader('retry-after', '5');
    const message = err.message === 'limit' ? 'You have opened many new repositories this hour; try again later.' : 'Busy reading other repositories; try again in a few seconds.';
    return sendJson(res, 503, { status: 'busy', error: message });
  }
  // The page renders at once and follows the build through /status.
  if (sub === '' && (req.method === 'GET' || req.method === 'HEAD')) return sendPage(req, res, repoPage(ref), centerHeaders);
  if (sub === 'status') {
    // A visit is when a new commit is looked for (repos.get started it): wait for that briefly, so a visitor who just
    // pushed sees the new listing start now, not on their next visit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([repos.checkHead(entry), new Promise((r) => (timer = setTimeout(r, 1500)))]).finally(() => clearTimeout(timer));
    return sendJson(res, 200, repoStatus(repos.peek(ref) ?? entry, siteUrl(req)));
  }
  // The page asks for this when the visitor starts typing a question: the index is built meanwhile, not after Ask.
  if (sub === 'warm' && req.method === 'POST') {
    if (readLimit.hit(ip) === 0) void repos.ensureIndex(entry).catch(() => {});
    return sendJson(res, 202, { indexed: entry.indexed });
  }
  // An AI's tool call and an AI answer wait longer for a first index than a page does.
  const ws = await repoWorkspace(entry, sub === 'mcp' || sub === 'answer' ? 40_000 : 20_000);
  if (!ws) {
    const status = entry.status === 'building' ? 503 : entry.notFound ? 404 : 502;
    if (status === 503) res.setHeader('retry-after', '3');
    return sendJson(res, status, { status: entry.status, error: entry.error ?? 'Still reading the repository.' });
  }
  return serveWorkspace(ws, sub, req, res, url, ip);
}

const server = createServer(async (req, res) => {
  inFlight++;
  res.on('close', () => inFlight--);
  const url = new URL(req.url ?? '/', 'http://localhost');
  const ip = clientIp(req.headers, req.socket.remoteAddress, PROXY_MODE);
  res.setHeader('x-content-type-options', 'nosniff');

  try {
    if (url.pathname === '/health') {
      const mem = process.memoryUsage();
      return sendJson(res, 200, {
        status: 'ok',
        service: 'agent',
        draining,
        memory: { rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576) },
        repos: repos.stats(),
      });
    }
    if (url.pathname === '/ready') {
      const ok = !draining && (await store.ready());
      return sendJson(res, ok ? 200 : 503, { ready: ok, durability: DURABILITY });
    }
    if (serveSiteFile(req, res, url.pathname)) return;
    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      return REPOS ? sendPage(req, res, landingPage, landingHeaders) : sendPage(req, res, centerPage, centerHeaders);
    }
    // The root docs' own help center, at /docs/ when the landing page has /. Its API is at the root either way.
    if (REPOS && (url.pathname === '/docs/' || url.pathname === '/docs') && req.method === 'GET') {
      return sendPage(req, res, centerPage, centerHeaders);
    }
    if (REPOS) {
      const ref = parseRepoPath(url.pathname);
      if (ref) return await serveRepo(ref, req, res, url, ip);
    }
    const sub = url.pathname.replace(/^\/(docs\/)?/, '').replace(/\/$/, '');
    if (allowReadCors(req, res, sub)) return;
    return await serveWorkspace(rootWorkspace, sub === '' && url.pathname.startsWith('/docs') ? 'docs' : sub, req, res, url, ip);
  } catch (error) {
    if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
    if (error instanceof IndexNotReady) {
      res.setHeader('retry-after', '3');
      return sendJson(res, 503, { error: 'Still indexing this repository; asking again.' });
    }
    console.error('[agent] request failed:', error);
    return sendJson(res, 500, { error: 'internal_error' });
  }
});

// Bind beyond loopback: Traefik (or Render's proxy) reaches the container over the network.
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🤖 agent agent on http://localhost:${PORT} (store: ${DURABILITY})`);
  void seedDocs();
  if (REPOS) void prewarm();
});

// Build the landing page's example repositories one after another, after start, so a visitor who clicks one gets
// an index that is already there.
async function prewarm() {
  // After start, the visitor who woke the instance comes first.
  await new Promise((r) => setTimeout(r, Number(process.env.HELPDOCK_PREWARM_DELAY_MS ?? 30_000)));
  const list = (process.env.HELPDOCK_PREWARM ?? EXAMPLE_REPOS.join(','))
    .split(',')
    .map((r) => parseRepoPath(`/${r.trim()}`))
    .filter((r): r is RepoRef & { rest: string } => r !== null);
  for (const ref of list) {
    // Visitors first: wait while any build runs, so pre-building never takes the slot a visitor needs.
    while (repos.stats().building > 0) await new Promise((r) => setTimeout(r, 2000));
    try {
      const entry = repos.get(ref);
      await entry.ready;
      if (entry.stores) await pageList(entry.stores.docs, entry); // warm the page list too
    } catch {
      // Busy or over memory: the example builds on its first visit instead.
    }
  }
}

// Drain on SIGTERM (flisk down, hot reload, docker stop): stop taking turns, let in-flight turns finish, then exit 0.
// Checkpoints are written before a turn is answered, so a drained exit loses no acknowledged turn.
function shutdown(signal: string) {
  if (draining) return;
  draining = true;
  console.log(`[agent] ${signal} received, draining ${inFlight} in-flight request(s)`);
  server.close(async () => {
    await store.close();
  });
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  const timer = setInterval(async () => {
    if (inFlight === 0 || Date.now() > deadline) {
      clearInterval(timer);
      await store.close();
      process.exit(0);
    }
  }, 100);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
