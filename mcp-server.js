#!/usr/bin/env node
// Longtake MCP server: gives agents (Claude Code and others) tools to control the
// studio via its REST API. Point it at your studio with two env vars:
//   STUDIO_URL   — https://longtake.studio, or a self-hosted instance over https (plain http only on this machine)
//   STUDIO_TOKEN — a personal agent token from account menu → API keys → Agent access
// Deps: npm i @modelcontextprotocol/sdk zod. Setup guide: https://longtake.studio/mcp
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');

// one trailing slash dropped: "https://longtake.studio/" + "/api/state" would ask for //api/state
const STUDIO_URL = (process.env.STUDIO_URL || 'http://localhost:3711').replace(/\/$/, '');
// Preferred: a personal agent token from the studio (account menu → "API keys" →
// "Agent access"). It signs in as the user who issued it and can be revoked alone.
const STUDIO_TOKEN = process.env.STUDIO_TOKEN || '';
// Legacy: the shared APP_PASSWORD. Always signs in as the studio owner — fine for
// your own studio, never hand it to someone else.
const STUDIO_PASSWORD = process.env.STUDIO_PASSWORD || '';
const AUTH_HEADER = STUDIO_TOKEN
  ? { Authorization: 'Bearer ' + STUDIO_TOKEN }
  : STUDIO_PASSWORD
    ? { Authorization: 'Basic ' + Buffer.from(':' + STUDIO_PASSWORD).toString('base64') }
    : {};

/* This file runs in two places: inside the studio's own folder, and as a copy downloaded
   from /mcp-server.cjs into a folder of the user's choosing. Everything that assumed the
   first case — the "cd here && npm start" advice, the path to the media folder — was
   simply wrong in the second, so the repo is claimed only when server.js is really here.
   "This machine" is judged by the parsed host, not the string: the old prefix match took
   http://localhost.example.com for a studio on the loopback. */
const STUDIO = (() => { try { return new URL(STUDIO_URL); } catch { return null; } })();
const isLocalStudio = ['localhost', '127.0.0.1', '[::1]'].includes(STUDIO?.hostname);
const STUDIO_DIR = fs.existsSync(path.join(__dirname, 'server.js')) ? __dirname : null;

/* The token is the whole account, so it travels over HTTPS — or to a studio on this very
   machine, where plain http never leaves the loopback. Checked before anything is sent: a
   mistyped http:// must not put the token on the wire even once. Without a token nothing
   secret would travel, so an address is only refused when there is one to protect. */
const STUDIO_URL_PROBLEM = !STUDIO || !['http:', 'https:'].includes(STUDIO.protocol)
  ? `STUDIO_URL is not an http(s) address: ${STUDIO ? `${STUDIO.protocol}//${STUDIO.host}` : /^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?$/.test(STUDIO_URL) ? STUDIO_URL : '(not shown — it does not look like an address)'}`
  // a login in the address would ride along with every request — and land in error messages
  : STUDIO.username || STUDIO.password
    ? `STUDIO_URL carries a login (${STUDIO.protocol}//…@${STUDIO.host}) — give the studio's address alone and the agent token in STUDIO_TOKEN.`
    : STUDIO.protocol === 'http:' && !isLocalStudio && (STUDIO_TOKEN || STUDIO_PASSWORD)
      ? `STUDIO_URL is plain http:// to ${STUDIO.host}, so the agent token (or the studio password) would cross the network unencrypted — nothing was sent. Use https:// (the cloud studio is https://longtake.studio); plain http:// is accepted only for a studio on this machine (localhost, 127.0.0.1, [::1]).`
      : null;

/* The studio labels every refusal a person can act on with a machine code —
   MODEL_NOT_ACTIVATED, NEEDS_ARK_KEY, MODERATION, RATE_LIMITED. In the browser the code is
   what hangs the link on the message, which is why some of those sentences carry no URL of
   their own; an agent that only reads the prose loses both the address and the ability to
   tell a rate limit from a moderation refusal. So the code travels in the message and on
   the error object. The code → guide map is not copied here on purpose: it lives in the
   studio (HELP_FOR in public/app.js) and a second copy would drift. */
function studioError(body, fallback) {
  /* Two answers carry `message` instead of `error`, and both mean the studio was not there to
     do anything (WEB-87): its own drain before a deploy ("restarting" — the call was never
     started) and Railway's edge while the next process boots ("Application failed to
     respond"). Without this the agent read a bare "HTTP 503" and could not tell it from a
     refusal worth giving up on. */
  const restarting = body.status === 'restarting';
  const edge = !body.error && !restarting && typeof body.message === 'string';
  const err = new Error(body.error
    || (restarting && `${body.message} Nothing was started.`)
    || (edge && `The studio did not answer (${body.message}) — it is restarting or redeploying. Wait a few seconds; before repeating a paid call, check take_status or scene_takes.`)
    || fallback);
  if (restarting || edge) {
    err.body = body;
    return err; // Railway's `code` is its HTTP status as a number, not a studio code
  }
  // the rest of the answer too: a refusal can carry what the tool needs next (the final
  // a DRAFT_ALREADY_FINISHED names, the inputs a moderation refusal names)
  err.body = body;
  if (body.code) {
    err.code = body.code;
    err.message += ` [${body.code}]`;
  }
  /* A moderation refusal names the inputs the vendor refused (`refused`: @name, kind,
     route). The studio keeps them out of the sentence for the dictionary's sake; an agent
     reads prose, so here they go into the message — which of three clips it was is the
     whole question. */
  if (Array.isArray(body.refused) && body.refused.length) {
    err.refused = body.refused;
    err.message += ` — refused: ${body.refused.map((r) => `@${r.name} (${r.kind})`).join(', ')}`;
  }
  return err;
}

async function api(pathname, options = {}) {
  if (STUDIO_URL_PROBLEM) throw new Error(STUDIO_URL_PROBLEM);
  let res;
  try {
    res = await fetch(STUDIO_URL + pathname, {
      headers: { 'Content-Type': 'application/json', ...AUTH_HEADER },
      ...options,
    });
  } catch {
    throw new Error(`Studio not responding at ${STUDIO_URL}. ${isLocalStudio
      ? (STUDIO_DIR ? `Start it: cd ${STUDIO_DIR} && npm start` : 'Start the studio serving that port.')
      : 'Check STUDIO_URL — a studio that is not on this machine cannot be started from here.'}`);
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    throw studioError(body, 'The studio rejected the sign-in. Set STUDIO_TOKEN to an agent token from the studio (account menu → "API keys" → "Agent access").');
  }
  // the status travels with the error: a caller can tell a route this studio does not have yet (404)
  if (!res.ok) throw Object.assign(studioError(body, `HTTP ${res.status}`), { status: res.status });
  return body;
}

/* A call the studio charges for. Its refusal for want of money or of a key says «your balance», and in a team's
   project that is the team's (WEB-530): passed on as it is, it sends the person to top up an account that does not
   pay there. The project is asked about only then. */
const NO_MEANS = /^(BALANCE_TOO_SMALL|KEY_REJECTED|NEEDS_\w+_KEY)$/;
async function paidCall(route, body) {
  try {
    return await api(route, { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    if (NO_MEANS.test(e.code || '')) {
      const st = await api('/api/state').catch(() => null);
      const id = body.projectId || st?.scenes?.find((s) => s.id === body.sceneId)?.projectId; // a film's render names only the scene
      const project = st?.projects?.find((p) => p.id === id);
      if (project?.teamId) e.message += ' This is a team\'s project, so the balance and the keys meant here are the team\'s: an admin of the team tops it up or adds a key. Topping up this account\'s own balance changes nothing here.';
    }
    throw e;
  }
}

const text = (data) => ({
  content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
});

/* a char that can continue an @name — @guard must not match inside @guard_gate */
const MENTION_CHAR = /[\w\-а-яё]/i;

/* the prompt can reference characters and assets by @name —
   we resolve the mentions into ids, the way the studio frontend does.
   Longest names first, and every claimed occurrence is blanked out (equal-length spaces),
   so a short name that is a prefix of a longer one doesn't drag an extra reference in. */
function parseMentions(state, projectId, prompt) {
  const entities = [
    ...state.characters.filter((c) => c.projectId === projectId).map((c) => ({ kind: 'character', id: c.id, name: c.name })),
    ...state.assets.filter((a) => a.projectId === projectId && !a.internal).map((a) => ({ kind: 'asset', id: a.id, name: a.name })),
  ].sort((a, b) => b.name.length - a.name.length);
  const characterIds = [];
  const mentionIds = [];
  let scan = prompt || '';
  for (const e of entities) {
    const tag = '@' + e.name;
    let hit = false;
    for (let i = scan.indexOf(tag); i !== -1; i = scan.indexOf(tag, i + 1)) {
      if (MENTION_CHAR.test(scan[i + tag.length] || '')) continue;
      if (MENTION_CHAR.test(scan[i - 1] || '')) continue; // me@hero.com is an address, not a tag
      hit = true;
      scan = scan.slice(0, i) + ' '.repeat(tag.length) + scan.slice(i + tag.length);
    }
    if (hit) (e.kind === 'character' ? characterIds : mentionIds).push(e.id);
  }
  return { characterIds, mentionIds };
}

/* Every local file that leaves this machine goes through here (upload_asset, create_character,
   generate_mocap's photos).
   The agent names the path, and an agent can be talked into naming the wrong one — so nothing is
   read until the path has shown it is what the studio takes: a media extension, a regular file
   (not a directory, a device or a pipe — nor, on Windows, a network share), no bigger than one upload request
   can carry, and first bytes that open the way a format of that kind opens. A key, a .env or a
   text file renamed to .png goes nowhere; what does go, goes to STUDIO_URL, into the account of
   whoever's token this is.
   The extension names the KIND, the bytes name the format: a PNG saved as .jpg is common and the
   studio reads formats by signature anyway, so it goes up as what it is, under its real type. */
const latin1 = (b, from, to) => b.length >= to && b.toString('latin1', from, to);
// an MPEG audio frame header: sync, a real version, layer III, a bitrate and a sample rate that exist
const mp3Frame = (b) => b.length >= 3 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0
  && ((b[1] >> 3) & 3) !== 1 && ((b[1] >> 1) & 3) === 1
  && (b[2] >> 4) !== 0 && (b[2] >> 4) !== 15 && ((b[2] >> 2) & 3) !== 3;
// an ID3v2 tag: "ID3", version 2–4, and a size whose four bytes are syncsafe (high bit clear)
const id3 = (b) => latin1(b, 0, 3) === 'ID3' && b[3] >= 2 && b[3] <= 4 && b.length >= 10 && [6, 7, 8, 9].every((i) => b[i] < 0x80);
/* ISO media (mp4, mov, m4a) opens on a box: a size that fits the file, then a type — ftyp first
   nearly always, a bare QuickTime movie may open on another. Size 1 means a 64-bit size follows,
   0 means "to the end of the file". */
const isoBox = (b, size) => {
  if (b.length < 8 || !['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(latin1(b, 4, 8))) return false;
  const box = b.readUInt32BE(0);
  return box === 0 || box === 1 || (box >= 8 && box <= size);
};
const FORMATS = [
  { kind: 'image', exts: ['jpg', 'jpeg'], mime: 'image/jpeg', opens: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { kind: 'image', exts: ['png'], mime: 'image/png', opens: (b) => latin1(b, 0, 8) === '\x89PNG\r\n\x1a\n' },
  { kind: 'image', exts: ['webp'], mime: 'image/webp', opens: (b) => latin1(b, 0, 4) === 'RIFF' && latin1(b, 8, 12) === 'WEBP' },
  { kind: 'image', exts: ['gif'], mime: 'image/gif', opens: (b) => ['GIF87a', 'GIF89a'].includes(latin1(b, 0, 6)) },
  { kind: 'audio', exts: ['mp3'], mime: 'audio/mpeg', opens: (b) => id3(b) || mp3Frame(b) },
  { kind: 'audio', exts: ['wav'], mime: 'audio/wav', opens: (b) => latin1(b, 0, 4) === 'RIFF' && latin1(b, 8, 12) === 'WAVE' },
  { kind: 'audio', exts: ['m4a'], mime: 'audio/mp4', opens: isoBox },
  { kind: 'audio', exts: ['ogg'], mime: 'audio/ogg', opens: (b) => latin1(b, 0, 4) === 'OggS' && b[4] === 0 },
  // reference clips — the two containers ModelArk reads (a Blender blockout is one of these)
  { kind: 'video', exts: ['mp4'], mime: 'video/mp4', opens: isoBox },
  { kind: 'video', exts: ['mov'], mime: 'video/quicktime', opens: isoBox },
];
const FORMAT_OF_EXT = Object.fromEntries(FORMATS.flatMap((f) => f.exts.map((e) => [e, f])));
const KIND_LIST = { image: 'jpg, png, webp, gif', audio: 'mp3, wav, m4a, ogg', video: 'mp4, mov' };
const KIND_NOUN = { image: 'an image', audio: 'an audio file', video: 'a video' };
// /api/assets takes up to 120 MB of JSON and base64 is 4/3 of the file: anything bigger would be refused there anyway
const UPLOAD_MAX_BYTES = Math.floor((120 * 1024 * 1024 - 64 * 1024) * 3 / 4);
// the file's size rounded, the limit rounded down: a file just over it must never read as equal to it
const mb = (bytes) => (bytes / 2 ** 20).toFixed(1);
const mbFloor = (bytes) => (Math.floor(bytes / 2 ** 20 * 10) / 10).toFixed(1);

/** The format of a file of this kind: the one its extension names when the bytes agree, else whichever of its kind they open as. */
function formatOf(kind, named, head, size) {
  if (named.opens(head, size)) return named;
  return FORMATS.find((f) => f.kind === kind && f.opens(head, size)) || null;
}

function readMediaFile(filePath, kind) {
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase().replace('.', '');
  const named = Object.hasOwn(FORMAT_OF_EXT, ext) ? FORMAT_OF_EXT[ext] : null;
  if (!named || (kind && named.kind !== kind)) {
    const takes = kind ? KIND_LIST[kind] : Object.values(KIND_LIST).join(', ');
    throw new Error(`Unsupported file format: .${ext} — ${kind ? `${kind} files` : 'files'} go up as ${takes} only.`);
  }
  // a network share or a device path on Windows: opening one already talks to another machine
  if (process.platform === 'win32' && /^(\\\\|\/\/)/.test(abs)) throw new Error(`${abs} is a network or device path — only a file on this machine can be uploaded.`);
  // non-blocking, so that a pipe dressed up as clip.mp4 cannot hang the server waiting for a writer
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (e) {
    throw new Error(`Cannot open ${abs}: ${e.code || e.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${abs} is not a regular file — nothing was uploaded.`);
    if (st.size > UPLOAD_MAX_BYTES) {
      throw new Error(`${abs} is ${mb(st.size)} MB; one upload carries up to ${mbFloor(UPLOAD_MAX_BYTES)} MB — nothing was uploaded.`);
    }
    const head = Buffer.alloc(Math.min(16, st.size));
    fs.readSync(fd, head, 0, head.length, 0);
    const format = formatOf(named.kind, named, head, st.size);
    if (!format) {
      throw new Error(`${abs} is not ${KIND_NOUN[named.kind]} the studio takes (${KIND_LIST[named.kind]}): its first bytes are none of those formats — nothing was uploaded.`);
    }
    const buf = Buffer.alloc(st.size);
    for (let at = 0; at < st.size;) {
      const n = fs.readSync(fd, buf, at, st.size - at, at);
      if (n === 0) throw new Error(`${abs} changed while it was being read — nothing was uploaded.`);
      at += n;
    }
    // judged again on what was actually read: the file may have been rewritten in between
    if (!format.opens(buf, buf.length)) throw new Error(`${abs} changed while it was being read — nothing was uploaded.`);
    return { abs, mime: format.mime, kind: format.kind, buf };
  } finally {
    fs.closeSync(fd);
  }
}

const dataUrlOf = (file) => `data:${file.mime};base64,${file.buf.toString('base64')}`;

/* ---- a Three.js film (WEB-599): a folder with a page in it ----
   The second way a file leaves this machine, with the same thought behind it: the agent names the folder and can be
   talked into naming the wrong one. So the folder has to hold the page that opens the film, it is never the home
   folder or a folder above it, links are not followed, hidden files and node_modules stay, and only the kinds of
   files a web page is made of go — by name, never one that calls itself a secret. What stayed is told. */
const FILM_EXTS = new Set(('html htm js mjs cjs css json glsl vert frag wgsl wasm glb gltf bin obj mtl fbx stl ply drc hdr exr ktx ktx2 basis cube '
  + 'png jpg jpeg webp gif svg avif mp3 wav ogg m4a aac flac opus ttf otf woff woff2 mp4 webm').split(' '));
const SECRET_NAME = /(^|[._-])(secrets?|credentials?|tokens?|passwords?|service-?account|private-?key)([._-]|$)/i;
const FILM_MAX = { files: 2000, bytes: 300 * 2 ** 20, fileBytes: 95 * 2 ** 20 }; // films.js LIMITS: the studio refuses more anyway
// the page's own title is the film's name, as in the studio's slate (public/film-files.js titleOf)
const NO_TITLE = /^(document|untitled.*|index(\.html)?|vite\b.*|(react|webpack|my) app|three\.?js( (app|scene|animation))?)$/i;
function filmTitle(html) {
  const title = (/<title[^>]*>([^<]{1,200})<\/title>/i.exec(html.slice(0, 64 * 1024))?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return NO_TITLE.test(title) ? '' : title;
}
function readFilmFolder(folder, entry) {
  const root = path.resolve(folder);
  if (process.platform === 'win32' && /^(\\\\|\/\/)/.test(root)) throw new Error(`${root} is a network or device path — only a folder on this machine can be sent.`);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`${root} is not a folder.`);
  const real = fs.realpathSync(root);
  const home = fs.realpathSync(os.homedir());
  if (home === real || home.startsWith(real.endsWith(path.sep) ? real : real + path.sep)) throw new Error(`${root} is not a film's folder — nothing was sent. Name the folder that holds the film and nothing else.`);
  const page = entry || 'index.html';
  if (!/\.html?$/i.test(page) || !fs.existsSync(path.join(real, page))) throw new Error(`There is no page ${page} in ${root} — nothing was sent. Name the page that opens the film in \`entry\`.`);
  const files = []; const left = [];
  let bytes = 0;
  const walk = (dir, under) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = under ? `${under}/${d.name}` : d.name;
      if (d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules') { walk(path.join(dir, d.name), rel); continue; }
      const ext = path.extname(d.name).slice(1).toLowerCase();
      if (!d.isFile() || d.name.startsWith('.') || !FILM_EXTS.has(ext) || SECRET_NAME.test(d.name)) { left.push(rel); continue; }
      const abs = path.join(dir, d.name);
      const { size } = fs.statSync(abs);
      bytes += size;
      if (size > FILM_MAX.fileBytes) throw new Error(`${rel} is ${mb(size)} MB; one file of a film can be up to ${mbFloor(FILM_MAX.fileBytes)} MB — nothing was sent.`);
      if (files.length >= FILM_MAX.files || bytes > FILM_MAX.bytes) throw new Error(`${root} is larger than a film can be (${FILM_MAX.files} files, ${mbFloor(FILM_MAX.bytes)} MB) — nothing was sent. Name the folder of the built film alone.`);
      files.push({ path: rel, abs, size });
    }
  };
  walk(real, '');
  for (const f of files) f.sha = createHash('sha256').update(fs.readFileSync(f.abs)).digest('hex');
  return { entry: page.split(path.sep).join('/'), title: filmTitle(fs.readFileSync(path.join(real, page), 'utf8')), files, left };
}
async function sendFilmFiles(film, files) {
  const bySha = new Map(files.map((f) => [f.sha, f]));
  const queue = [...(film.missing || [])];
  let last = film;
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let sha = queue.shift(); sha; sha = queue.shift()) {
      const f = bySha.get(sha);
      const answer = await api(`/api/films/${film.id}/files/${sha}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...AUTH_HEADER }, body: fs.readFileSync(f.abs) });
      if (!answer.missing || !last.missing || answer.missing.length <= last.missing.length) last = answer;
    }
  }));
  return last;
}
/* The film as the studio has it, waited for while its check runs, and the picture of a dozen of its moments. */
const FILM_WAIT_MS = 45e3; // under the minute some hosts give a tool
async function filmAnswer(film, extra = {}) {
  const until = Date.now() + FILM_WAIT_MS;
  while (film.state === 'checking' && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 3000));
    film = await api(`/api/films/${encodeURIComponent(film.id)}`);
  }
  const { sheet, priceCents, minutes, redraw, side, ...rest } = film;
  const resolution = Object.keys(FILM_SIDES).find((k) => FILM_SIDES[k] === side) || 'own';
  const redrawn = !film.basedOn || film.state !== 'ready' ? undefined
    : redraw ? { stretches: redraw, note: redraw.length ? 'Only these stretches (seconds) are drawn and paid for; the rest is kept from the take.' : 'The picture is the same: only the soundtrack is replaced.' }
      : 'The whole film is drawn again: nothing of the take can be kept (its size, frame rate or encoder differs, or the take is gone).';
  const next = {
    checking: film.waiting ? 'All graphics cards are busy or one is just starting: the check waits in line, for half an hour at most, and begins by itself. Call film_status with this id.'
      : 'The check is running on a graphics card. Call film_status with this id.',
    ready: `Look at the picture, then tell the person the price, ${dollars(priceCents)}, and render with render_film only on their yes.`,
    problems: film.problems?.some((p) => p.kind === 'same')
      ? 'The studio sees no difference from the take. If something small did change, call check_film again and name the seconds in changed, or leave basedOn out to draw the whole film.'
      : 'The film cannot be rendered like this. Fix the problems in the code and call check_film again: only changed files are sent.',
  }[film.state];
  const answer = text({ ...rest, resolution, price: dollars(priceCents), aboutMinutes: minutes, redrawn, next, ...extra });
  if (sheet && film.state !== 'checking') {
    const res = await fetch(STUDIO_URL + sheet, { headers: AUTH_HEADER }).catch(() => null);
    if (res?.ok) answer.content.push({ type: 'image', data: Buffer.from(await res.arrayBuffer()).toString('base64'), mimeType: 'image/jpeg' });
  }
  return answer;
}

/* Length of a voice sample, in seconds — the studio stores it and checks two limits before
   a render (each clip at least 2 s, all clips in one take within the model's window). In the
   browser the number comes from an <audio> element; here it is read out of the file itself.
   Only mp3 and wav are measured — the video model takes nothing else. Unreadable file →
   null, and the upload goes without a duration, exactly as it did before. */
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const MP3_KBPS = {
  3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],   // MPEG 1, layer III
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],       // MPEG 2 / 2.5
};
function mp3Seconds(buf) {
  let at = 0;
  // an ID3v2 tag sits in front of the audio and its size is a syncsafe 28-bit integer
  if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') {
    at = 10 + ((buf[6] & 0x7f) << 21 | (buf[7] & 0x7f) << 14 | (buf[8] & 0x7f) << 7 | (buf[9] & 0x7f));
  }
  let seconds = 0;
  while (at + 4 <= buf.length) {
    if (buf[at] !== 0xff || (buf[at + 1] & 0xe0) !== 0xe0) { at++; continue; } // resync
    const version = (buf[at + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (buf[at + 1] >> 1) & 3;   // 1 = layer III
    const rates = MP3_RATES[version];
    const kbps = MP3_KBPS[version === 3 ? 3 : 2][(buf[at + 2] >> 4) & 0xf];
    const rate = rates && rates[(buf[at + 2] >> 2) & 3];
    if (layer !== 1 || !rate || !kbps) { at++; continue; }
    const samples = version === 3 ? 1152 : 576; // per frame: MPEG1 vs MPEG2/2.5
    const size = Math.floor(((samples / 8) * 1000 * kbps) / rate) + ((buf[at + 2] >> 1) & 1);
    if (size < 24) { at++; continue; }
    // the first frame is often a Xing/Info header (a VBR table, no audio) — not playtime
    const header = seconds === 0 && /Xing|Info/.test(buf.toString('latin1', at + 4, Math.min(at + size, buf.length)));
    if (!header) seconds += samples / rate; // samples per frame ÷ sample rate
    at += size;
  }
  return seconds || null;
}
function wavSeconds(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF') return null;
  let at = 12; let byteRate = 0;
  while (at + 8 <= buf.length) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 20 <= buf.length) byteRate = buf.readUInt32LE(at + 16);
    if (id === 'data') return byteRate ? Math.min(size, buf.length - at - 8) / byteRate : null;
    at += 8 + size + (size % 2); // chunks are word-aligned
  }
  return null;
}
function audioSecondsOf(file) {
  try {
    const secs = file.mime === 'audio/wav' ? wavSeconds(file.buf) : file.mime === 'audio/mpeg' ? mp3Seconds(file.buf) : null;
    return secs > 0 && Number.isFinite(secs) ? Number(secs.toFixed(2)) : null;
  } catch { return null; }
}

/* Length and frame size of a clip, measured here as a fallback only: the studio measures the
   file itself (WEB-382) and takes these numbers when its own ffprobe cannot read it. With no
   ffprobe for this process (null here), or one that answered without a length, the clip goes up
   without them. */
function videoMeta(filePath) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path.resolve(filePath)], { encoding: 'utf8' });
    const j = JSON.parse(out); const st = (j.streams || [])[0] || {};
    const duration = Number(j.format?.duration);
    return { duration: duration > 0 ? Number(duration.toFixed(2)) : undefined, width: st.width || undefined, height: st.height || undefined };
  } catch { return null; }
}

/* A paid mockup sheet that the studio would not store, written to the temp folder (generate_mocap).
   Every sheet gets a folder of its own: calls that fail together (a studio refusing every upload at
   once) must not meet in one file name, and a name that can be guessed is one somebody else can
   plant a link under. The folder is the owner's alone (0700), the file in it is only ever created
   (flag 'wx'), never overwritten, and readable by the owner only. Returns the file's path, or null
   when the data URL is not an image or nothing can be written. */
function keepPaidSheet(dataUrl) {
  try {
    const comma = String(dataUrl || '').indexOf(',');
    const mime = /^data:(image\/[\w.+-]+);base64$/.exec(dataUrl.slice(0, comma))?.[1];
    if (!mime) return null;
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[mime] || 'png';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'longtake-mockup-'));
    const file = path.join(dir, `sheet.${ext}`);
    fs.writeFileSync(file, Buffer.from(dataUrl.slice(comma + 1), 'base64'), { flag: 'wx', mode: 0o600 });
    return file;
  } catch { return null; }
}

/* Engine ids, copied from the studio's MODELS list (server.js). A zod enum is fixed when the
   tool is registered, so it cannot be built from /api/state — adding an engine to the studio
   means adding its id here (estimate_cost asks the studio, POST /api/estimate, WEB-387). */
const MODEL_IDS = [
  'dreamina-seedance-2-6-261215', 'dreamina-seedance-2-6-flash-261215', 'dreamina-seedance-2-5-260628', 'dreamina-seedance-2-5-flash-261115', 'dreamina-seedance-2-0-260128',
  'dreamina-seedance-2-0-fast-260128', 'dreamina-seedance-2-0-mini-260615',
  // 1.2 since WEB-290: Google switches gemini-omni-1.1-flash off on 3.12.2026 (the studio shoots that id on 1.2)
  'gemini-omni-1.2-flash',
  // the three Veo 3.1 ids left on 22.10.2026, when Google switched them off in the Gemini API (WEB-289)
  'kling-3.0', 'kling-3.0-turbo', 'kling-3.0-omni', 'kling-4.0', 'kling-4.0-flash',
];
const MODEL_NOTE = 'defaults to Seedance 2.0. Seedance: 4–15 s, adaptive ratio, references and voice samples (2.6: 720p, 1080p and 4K only, up to 30 s, 30 references, no drafts; 2.6 Flash: up to 30 s, 480p, 720p and 1080p, 10 references, no drafts; 2.5: up to 30 s, 30 references; 2.5 Flash: up to 30 s, 480p and 720p only, 10 references, no drafts). Gemini Omni 1.2: 16:9/9:16, 3–15 s (3–10 between a first and a last frame), up to 6 reference images, no voice, billed in tokens after the render. Kling 3.0 and 3.0 Turbo: 16:9/9:16/1:1, 3–15 s, no reference images. Kling 3.0 Omni: 16:9/9:16/1:1, 3–15 s, up to 7 reference images. Kling 4.0: adaptive ratio, 3–30 s, up to 4K, up to 10 reference images, sound always on; Kling 4.0 Flash: the same at 720p only, 3–20 s. No Kling model takes a voice sample or a reference clip. Prices differ by an order of magnitude — ask estimate_cost first.';

const noRate = (m, resolution) => (m.resolutions?.includes(resolution)
  ? `Cost estimate unavailable — the studio reports no rate for ${m.id} at ${resolution} (update the studio).`
  : `Cost estimate unavailable — ${m.id} does not shoot ${resolution} (it has ${(m.resolutions || []).join(', ')}).`);

/* Tool annotations: what a call does to the world, for the host. Hosts act on them their own way —
   Claude Code runs read-only tools in parallel and lets them run in plan mode; a host that confirms
   writes can let reads through — and fill a missing hint differently: the protocol's default is the
   cautious one, Claude Code reads it as false. So every tool spells out all four. Open world here
   means the call acts at a vendor on the user's key (a render, a cancel). A read stays a read even
   though GET /api/tasks nudges the vendor poll along and GET /api/state scaffolds a first project
   for an account left with none. */
/* A take id goes into a URL path, and fetch resolves "..": a free string here once let
   "../projects/<id>" turn cancel_take into DELETE /api/projects/<id>. Ids are cgt-…, veo_…,
   omni_…, kling_… and h3_… — letters, digits, "_" and "-". */
const TASK_ID = z.string().regex(/^[\w-]{1,128}$/, 'a take id: letters, digits, "_" and "-" only');

const READS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CREATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const RENDERS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const DELETES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
// a change that the same call makes again to the same state, and that loses nothing (noise_faces, WEB-166)
const EDITS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const server = new McpServer({ name: 'seedance-studio', version: '1.2.0' }); // = npm longtake-mcp; bumped with it

const dollars = (cents) => (Number.isFinite(cents) ? `$${(cents / 100).toFixed(2)}` : undefined);

server.tool(
  'studio_overview',
  'Studio overview: projects with folders and scenes (ids and names), characters, assets, active renders. Call this first — all other tools use ids from here. Projects of the teams this account is on are here too: `team` on a project names the team it belongs to, and `teams` lists the teams. Whatever is shot in a team\'s project is paid by the team — on its keys, else from its balance — never by this account, and everyone on the team sees it. A team with readOnly: true has no paid plan: its projects can be read, nothing new can be made in them.',
  {},
  READS,
  async () => {
    /* WEB-470: a render runs on the account's own BytePlus key or is paid from its balance, so
       "ready" is either of the two — the key alone said "not ready" to an account that shoots on
       its balance. /api/me is read only for the balance; a studio that does not answer it leaves
       the key's word. Projects no longer lock (WEB-460): every project comes back as a tree. */
    const [s, me] = await Promise.all([api('/api/state'), api('/api/me').catch(() => null)]);
    /* The teams (WEB-530): a studio from before them sends none, and the field is left out then, as
       for an account on no team. The same two figures as the account's own, read of the team's payer. */
    const teams = s.me?.teams || [];
    const teamOf = (id) => teams.find((t) => t.id === id);
    const overview = {
      apiReady: Boolean(s.config.hasKey || me?.balance?.spendable),
      balance: dollars(me?.balance?.cents),
      teams: teams.length ? teams.map((t) => ({
        id: t.id, name: t.name, role: t.role, readOnly: Boolean(t.readOnly),
        apiReady: Boolean(!t.readOnly && (t.pay?.keys?.ark?.set || t.pay?.balance?.spendable)),
        balance: dollars(t.pay?.balance?.cents),
      })) : undefined,
      activeRenders: s.tasks.filter((t) => t.status === 'queued' || t.status === 'running').length,
      projects: s.projects.map((p) => ({
        id: p.id,
        name: p.name,
        team: p.teamId ? { id: p.teamId, name: teamOf(p.teamId)?.name } : undefined,
        folders: s.folders.filter((f) => f.projectId === p.id).map((f) => ({
          id: f.id,
          name: f.name,
          scenes: s.scenes.filter((sc) => sc.folderId === f.id).map((sc) => ({
            id: sc.id,
            name: sc.name,
            takes: s.tasks.filter((t) => t.sceneId === sc.id).length,
          })),
        })),
        characters: s.characters.filter((c) => c.projectId === p.id).map((c) => ({
          id: c.id,
          name: '@' + c.name,
          hasVoice: Boolean(c.voiceAssetId || c.arkVoiceAsset),
          verifiedActor: Boolean(c.arkImageAsset || c.arkVoiceAsset),
          // screen test, run from the studio by hand (none on save since WEB-467): 'rejected' means
          // the portrait failed content moderation then; 'untested' is the usual answer
          screenTest: (c.imageAssetId || c.arkImageAsset) ? (c.check?.status || 'untested') : undefined,
        })),
        /* internal = a character's own portrait or voice sample: not listed in the library,
           not deletable and not @-mentionable — the studio hides them the same way
           (projectAssets in app.js). Listed here they read as ordinary references, and a
           name they do not even reserve can be claimed by a real asset later. */
        assets: s.assets.filter((a) => a.projectId === p.id && !a.internal).map((a) => `@${a.name} (${a.kind})`),
      })),
    };
    return text(overview);
  }
);

server.tool('create_project', 'Create a project (scaffolded with "Episode 1" and "Scene 1"): the account\'s own, or — with teamId — a team\'s.', {
  name: z.string(),
  teamId: z.string().optional().describe('id of the team the project is for (studio_overview → teams): the team owns it and pays for what is shot in it, and everyone on the team works in it. A team\'s project stays the team\'s. Omit for a project of the account\'s own, which this account pays for'),
}, CREATES, async ({ name, teamId }) => {
  /* Asked before the project is made (WEB-530): a studio that knows no teams would ignore the id and
     make a personal project, and the takes in it would be this account's to pay. */
  if (teamId) {
    const teams = (await api('/api/me')).teams || [];
    if (!teams.some((t) => t.id === teamId)) {
      throw new Error(`This account is on no team with the id ${teamId} — no project was made. ${teams.length ? `Its teams: ${teams.map((t) => `${t.name} (${t.id})`).join(', ')}.` : 'It is on no team at all.'}`);
    }
  }
  const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, teamId }) });
  const s = await api('/api/state');
  const folder = s.folders.find((f) => f.projectId === p.id);
  const scene = s.scenes.find((sc) => sc.projectId === p.id);
  return text({ project: p, folderId: folder?.id, sceneId: scene?.id });
});

server.tool('create_folder', 'Create a folder (episode) in a project — a "Scene 1" appears inside.', { projectId: z.string(), name: z.string() }, CREATES, async (args) => {
  const f = await api('/api/folders', { method: 'POST', body: JSON.stringify(args) });
  const s = await api('/api/state');
  return text({ folder: f, sceneId: s.scenes.find((sc) => sc.folderId === f.id)?.id });
});

server.tool('create_scene', 'Create a scene in a folder.', { folderId: z.string(), name: z.string() }, CREATES, async (args) => {
  return text(await api('/api/scenes', { method: 'POST', body: JSON.stringify(args) }));
});

server.tool(
  'upload_asset',
  'Upload a local file (image, audio, or a reference clip) to the project\'s References (the studio\'s tab for pictures, clips and sound). Returns the name for @mentions. A picture from References mentioned as @name reaches the video model exactly as it is — to put a face in front of a video model, make it a character\'s portrait (create_character): that lays the anti-moderation grain on it; for a picture with faces that is nobody\'s portrait (a location, a prop, a crowd), noise_faces lays the grain on its faces only. A clip (mp4/mov, 2–30 s, 480p to 4K) mentioned as @name goes to Seedance as a reference video — motion, camera movement, pacing, an effect — and its seconds are billed as input on top of the take. The studio measures the length and frame of an audio file or a clip itself; durationSec, width and height are only a fallback for a file it cannot read.',
  {
    projectId: z.string(), filePath: z.string().describe('absolute path to the file'), name: z.string().optional(),
    durationSec: z.number().positive().optional().describe('length of an audio or video file in seconds — a fallback: the studio measures the file itself'),
    width: z.number().int().positive().optional().describe('frame width of a clip in px — a fallback: the studio measures the file itself'),
    height: z.number().int().positive().optional().describe('frame height of a clip in px — a fallback: the studio measures the file itself'),
  },
  CREATES,
  async ({ projectId, filePath, name, durationSec, width, height }) => {
    const file = readMediaFile(filePath);
    const isVideo = file.kind === 'video';
    // ffprobe gets the absolute path just checked, not the agent's string (it opens the file again itself)
    const meta = isVideo ? videoMeta(file.abs) : null;
    /* The studio measures the file itself (WEB-382); what is measured here travels only as its
       fallback, for a file the studio's ffprobe cannot read. */
    const body = {
      projectId, name: name || path.basename(filePath), dataUrl: dataUrlOf(file),
      duration: durationSec ?? (isVideo ? meta?.duration : audioSecondsOf(file) ?? undefined),
      width: width ?? meta?.width, height: height ?? meta?.height,
    };
    const asset = await api('/api/assets', { method: 'POST', body: JSON.stringify(body) });
    if (isVideo && !asset.width) {
      asset.note = 'The studio could not read this clip\'s frame size, so it went up unchecked — the vendor will judge the size at render time.';
    }
    // the studio looks for faces in every library picture (asset.faces / faceSize)
    if (asset.faces > 0) {
      asset.note = 'There is a face in this picture. If it is a character, cast it: create_character with imageAssetId = this asset\'s id, then mention the character — its portrait goes to the video model prepared against moderation. If it is a location, a prop or any other reference with people in it, call noise_faces with this asset\'s id: the grain goes on its faces only, and the rest of the picture stays as it is. Mentioned as @name untreated, the picture goes exactly as it is, and a photoreal face in it can get the take refused.';
    }
    return text(asset);
  }
);

server.tool(
  'noise_faces',
  'Noise the faces on a picture in References (WEB-166) — the second way out of a face in a picture, beside create_character: for a location, a prop, a crowd or a wall of framed photos that is nobody\'s portrait. The studio lays its anti-moderation grain on the heads it finds in the picture, at a fixed level (60), and from then on the video models get that copy whenever the picture is mentioned as @name (Seedance still gets a picture drawn by Seedream from text clean, as it always does); the rest of the picture is untouched, and the clean file stays for previews. off: true takes the noise away again. A picture that is a character\'s portrait is refused here: its grain belongs to that character. If a take with the noised picture is still refused, make the face a character instead: its grain can be raised there.',
  {
    assetId: z.string().describe('a picture in the project\'s References (upload_asset returns its id)'),
    off: z.boolean().optional().describe('true takes the noise away: the picture goes to the video models exactly as it is again'),
  },
  EDITS,
  async ({ assetId, off }) => text(await api(`/api/assets/${encodeURIComponent(assetId)}`, { method: 'PATCH', body: JSON.stringify({ grainFaces: !off }) })),
);

/* The character sheet's layout (WEB-446) — a copy of public/rules.js SHEET: this file is also
   downloaded alone (/mcp-server.cjs) and cannot require the studio's rules, so it keeps the lines
   itself, and test/unit/rules.test.js holds them equal to the studio's. generate_mocap draws the same
   16:9 sheet as the Art Dept's «Character sheet» (the Cast dialog draws none since WEB-448). */
const SHEET = {
  layout: [
    'CHARACTER SHEET (4 VIEWS, GRAY BACKDROP, 16:9).',
    'A single 16:9 character sheet of one character on a plain neutral gray studio backdrop, laid out as four views:',
    'Across the left two-thirds of the frame, two equal full-body panels side by side with a thin dark divider, each framing the figure from the top of the head to the feet, shoes fully in frame:',
    'Panel 1 — full-body front view, standing straight, arms relaxed at the sides, facing camera.',
    'Panel 2 — full-body left profile view, same standing pose, in strict side profile facing left.',
    'In the right third of the frame, the same two angles as bust portraits (head and shoulders), stacked one above the other:',
    'Top — bust portrait, front view, looking straight into the lens.',
    'Bottom — bust portrait in strict left profile.',
    'Neutral relaxed expression in every view: calm direct gaze, lips closed, no smile — a clean identity reference.',
  ],
  after: [
    'Layout and consistency: identical lighting and identical gray backdrop in every view; same character, same wardrobe, same hair everywhere.',
    'Lighting: neutral soft even wrap-around studio light, near-shadowless, no color cast, readable surface detail, eye catchlights.',
  ],
  locks: [
    'LOCKS: exactly one identical character shown in four views (full-body front and full-body left profile, both head-to-toe, plus two stacked bust portraits: front and left profile); feet and shoes visible in both full-body panels; neutral expression, no smile, in every view; plain gray backdrop.',
    'No text, no labels, no extra characters, no cropping of the body.',
  ],
  style: {
    photos: 'photorealistic — the real person from the photos',
    words: 'the visual style the description names; sharp realistic photo if it names none',
  },
};
// public/rules.js sheetSaid — the words closed with one full stop, their own «!» or «?» kept; spaces alone are no words
const sheetSaid = (description) => {
  let words = String(description || '').trim();
  let end = words.length;
  while (end && (words[end - 1] === '.' || /\s/.test(words[end - 1]))) end--;
  words = words.slice(0, end);
  return words && (/[!?]$/.test(words) ? words : `${words}.`);
};
const sheetPrompt = (identity, style) => [
  ...SHEET.layout,
  identity,
  ...SHEET.after,
  `Style: ${style}; full head-to-toe bodies in both full-body panels, fine facial detail in both busts.`,
  ...SHEET.locks,
].join('\n');

server.tool(
  'generate_mocap',
  'Generate a character mockup sheet (16:9, 4 views: full-body front and strict left profile, the same two angles as busts — the studio\'s one sheet layout). From a real-person photo (photoPaths) and/or a text description. Engine: Seedream (BytePlus), falling back to Gemini, then to Seedream through OpenRouter. Paid like the same button in the studio: the account\'s own key for that provider when it may use own keys (Premium, or an account created before 26 Nov 2026) and holds one, otherwise the balance; in a team\'s project the team pays, on its key or from its balance. The result is saved as an asset in References. Pass its id to create_character as imageAssetId to cast it — the sheet gets the anti-moderation grain at that moment.',
  {
    projectId: z.string(),
    description: z.string().optional().describe('who it is; required when there are no photos; write the style right here'),
    photoPaths: z.array(z.string()).max(14).optional().describe('paths to photos of the person (up to 14)'),
    assetName: z.string().optional().describe('name for the @mention; without it the sheet is called "mockup" (then mockup-2, …) — this tool has no character name to build one from'),
  },
  RENDERS,
  async ({ projectId, description, photoPaths, assetName }) => {
    const said = sheetSaid(description); // a description of spaces alone is no description
    if (!said && !photoPaths?.length) throw new Error('Need a description and/or photos.');
    const refs = (photoPaths || []).map((photo) => dataUrlOf(readMediaFile(photo, 'image')));
    const identity =
      (refs.length ? 'The character is the EXACT person shown in the provided photos — identity must match the photos perfectly: same face, hairstyle, build, skin tone.' : '') +
      (said ? ` The character: ${said}` : '');
    const prompt = sheetPrompt(identity.trim(), refs.length ? SHEET.style.photos : SHEET.style.words);
    /* projectId books the spend to this project — without it the frame is billed to the
       studio total and never shows up in the project's own figure. */
    const r = await paidCall('/api/banana', { projectId, prompt, aspectRatio: '16:9', imageSize: '2K', referenceDataUrls: refs });
    /* The sheet is paid for the moment /api/banana answers, and nothing on the studio's side
       holds it until /api/assets takes it. If the studio will not store it (disk or quota full, a
       dropped connection) the picture exists only here: the agent would get an error and no sheet,
       and calling generate_mocap again — the natural next move — pays a second time. The sheet
       goes into a file first, and the refusal says where it is. */
    let asset;
    try {
      asset = await api('/api/assets', { method: 'POST', body: JSON.stringify({ projectId, name: assetName || 'mockup', dataUrl: r.dataUrl }) });
    } catch (e) {
      const saved = keepPaidSheet(r.dataUrl);
      throw Object.assign(new Error(`${e.message}\n${saved
        ? `The sheet is already paid for and saved at ${saved} — do NOT call generate_mocap again (that pays twice). Fix the cause above, then upload that file with upload_asset.`
        : 'The sheet is already paid for, but it could not be saved to a file here either — calling generate_mocap again pays twice.'}`), { code: e.code, body: e.body });
    }
    return text({ asset, engine: r.engine, engineModel: r.engineModel });
  }
);

server.tool(
  'create_character',
  'Create a character: name (for @mentions) + appearance (a local sheet via imageFilePath, or an assetId from References) + voice (audio file or assetId). The voice is locked in — it does not change from scene to scene. Creating a character renders nothing and costs nothing: the portrait is not screen-tested on save. Whether it clears content moderation shows on the first take — a refused reference is turned down before any render, at no charge, and the refusal names it; raise grainLevel or replace the portrait (a clearly animated one, or a verified actor asset://).',
  {
    projectId: z.string(),
    name: z.string(),
    imageAssetId: z.string().optional().describe('an existing asset from References — it becomes the character\'s portrait and gets the anti-moderation grain at that moment (the clean file stays for previews; the asset itself stays in References). If the picture already carries a grain set for a character (another one wears it, or it was a portrait before) and grainLevel asks for a different one, this character gets a copy of its own instead and the picture stays as it is — imageAssetId in the answer then names the copy. Another character\'s own portrait file (not listed in References) is refused: attach the picture via imageFilePath'),
    imageFilePath: z.string().optional().describe('path to a local character sheet — preferred for a photorealistic face: the file is stored as the character\'s own (not listed in References) and gets the automatic anti-moderation grain, the way attaching a file in Cast does'),
    voiceAssetId: z.string().optional(),
    voiceFilePath: z.string().optional().describe('path to a 2–15 s voice sample — mp3 or wav only, the video model takes nothing else; all speaking characters in one take share that 15 s window (30 s on Seedance 2.6, 2.6 Flash, 2.5 and 2.5 Flash)'),
    arkImageAsset: z.string().optional().describe('asset:// of a verified BytePlus actor'),
    arkVoiceAsset: z.string().optional(),
    grainLevel: z.number().int().min(10).max(100).optional().describe('strength of the anti-moderation grain on the portrait, 10–100 (default 60): the percent of black the darkest grain cell may reach. The grain lies on the heads the studio finds in the picture (the whole picture when it finds no face); costume, props and background reach the model untouched. Raise it when Seedance 2.5 refuses a face that 2.0 accepts; the clean portrait is kept for previews, only the copy shown to the video model changes'),
    grain: z.boolean().optional().describe('false creates the character with the anti-moderation grain switched off: every video model gets the clean portrait — a face the filters read as a real person is then refused far more often. Omit it (or true) for the grain, which is the default. A picture straight out of Seedream keeps its grain whatever is sent'),
  },
  /* Additive since WEB-57: a new character, its own files, a twin for a picture nobody had
     treated. A picture whose grain someone else relies on is copied rather than rebuilt, and the
     sweep that rides on every character save collects only files nobody can reach — abandoned
     dialog uploads. No vendor is called since WEB-467 (the save runs no screen test), so it is
     a CREATE, not a RENDER: nothing outside the studio is touched. */
  CREATES,
  async ({ projectId, name, imageAssetId, imageFilePath, voiceAssetId, voiceFilePath, arkImageAsset, arkVoiceAsset, grainLevel, grain }) => {
    /* internal: a file handed to the character belongs to the character, not to the library —
       it is not listed, not @-mentionable and dies with it, exactly as in the cast dialog.
       Both files are read and checked before either goes up: a voice sample refused after the
       portrait was uploaded would leave that portrait behind with no character to wear it. */
    const image = !imageAssetId && imageFilePath ? readMediaFile(imageFilePath, 'image') : null;
    const voice = !voiceAssetId && voiceFilePath ? readMediaFile(voiceFilePath, 'audio') : null;
    let imageId = imageAssetId || null;
    if (image) {
      /* grain: the server lays the anti-moderation noise over the sheet and keeps that copy
         next to the clean one — the only version the video model is shown. Without it a
         photoreal face is refused far more often, and the studio's own advice ("attach it as
         a file, files get the grain") is something an agent cannot otherwise follow. */
      const a = await api('/api/assets', {
        method: 'POST',
        // the grain switched off (WEB-166): no twin — the character save below records the choice
        body: JSON.stringify({ projectId, name: name + '-mockup', dataUrl: dataUrlOf(image), internal: true, grain: grain !== false, grainLevel }),
      });
      imageId = a.id;
    }
    let voiceId = voiceAssetId || null;
    if (voice) {
      /* duration: the studio checks the length of reference audio before a render, and the
         check needs a number — without it a 30 s sample only fails at the vendor. */
      const a = await api('/api/assets', {
        method: 'POST',
        body: JSON.stringify({ projectId, name: name + '-voice', dataUrl: dataUrlOf(voice), duration: audioSecondsOf(voice) || undefined, internal: true }),
      });
      voiceId = a.id;
    }
    const saved = await api('/api/characters', {
      method: 'POST',
      body: JSON.stringify({ projectId, name, imageAssetId: imageId, voiceAssetId: voiceId, arkImageAsset: arkImageAsset || null, arkVoiceAsset: arkVoiceAsset || null, grainLevel, grain }),
    });
    // the studio answers with a copy's id when the picture's grain was somebody else's (WEB-57)
    if (imageAssetId && saved.imageAssetId && saved.imageAssetId !== imageAssetId) {
      saved.note = 'That picture already carries a grain set for a character (another one wears it, or it was a portrait before), so this character got a copy of its own at the level asked (imageAssetId now names the copy; portraitAsset describes it). The picture in References, and whoever wears it, are unchanged.';
    }
    return text(saved);
  }
);

/* A draft's final, as take_status shows it: the newest take made from it that has not ended
   without a render. The same rule as the reel's finalOf (public/app.js) and the studio's own
   check, which refuses a second final with DRAFT_ALREADY_FINISHED (server.js prepareFinish). */
const GONE_STATUS = ['failed', 'cancelled', 'expired'];
const finalOf = (tasks, draftId) => tasks.find((t) => t.finishOf === draftId && !GONE_STATUS.includes(t.status));
// `by` — who shot it, in a team's project only (the studio names nobody elsewhere)
const brief = (t) => ({ id: t.id, takeNo: t.takeNo, status: t.status, by: t.by });

server.tool(
  'generate_video',
  'Generate a take (video) in a scene. In the prompt you can reference characters and assets by @name (see studio_overview) — the studio attaches portraits, voices and references itself. A @clip from References goes to Seedance as a reference video (say what to take from it: "the camera movement of @clip", "the pacing of @clip"); up to 3 clips per take on the 2.0 family, 10 on 2.6 and 2.5, 5 on 2.6 Flash and 2.5 Flash, 30 s of reference video in total, and every second of it is billed on top of the take. Write the prompt in English: Russian is not among the prompt languages of these models, and the studio translates it only if its owner switched translation on. With draft: true it shoots a Seedance 2.5 draft — 480p, billed as an ordinary 480p take — that finish_draft can later render again as the same shot in 1080p or 4K; shoot several (variants) and finish the one that works. Paid like a press in the studio: the account\'s own key for the model\'s provider when it may use own keys (Premium, or an account created before 26 Nov 2026) and holds one, otherwise the balance; a balance smaller than the take is refused with BALANCE_TOO_SMALL, and only the person can top it up, in the web studio. In a team\'s project the team pays instead, on its keys, else from its balance; the team\'s admins top it up, and TEAM_READ_ONLY means the team has no paid plan. The task is async: track it via take_status.',
  {
    sceneId: z.string(),
    prompt: z.string(),
    model: z.enum(MODEL_IDS).optional().describe(`${MODEL_NOTE} With draft: true the default is the model that shoots drafts (Seedance 2.5).`),
    resolution: z.enum(['360p', '480p', '720p', '1080p', '4K']).optional().describe('defaults to 720p, the one size every engine has (a draft: 480p, the only size drafts are shot in); 360p is Omni only, 480p is Seedance only (not 2.6), 4K is on Seedance 2.6, Seedance 2.0, Seedance 2.5, Gemini Omni 1.2, Kling 3.0, Kling 3.0 Omni and Kling 4.0'),
    ratio: z.enum(['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9']).optional().describe('defaults to adaptive on Seedance and to 16:9 on engines that have no adaptive; 2.6, 2.6 Flash, 2.5 and 2.5 Flash with a first/last frame accept adaptive only'),
    duration: z.number().int().optional().describe('4–15 sec (Seedance 2.0), 4–30 (2.6, 2.6 Flash, 2.5 and 2.5 Flash), 3–15 (Gemini Omni 1.2, Kling 3.0 and 3.0 Omni), 3–20 (Kling 4.0 Flash), 3–30 (Kling 4.0), or -1 = model decides (Seedance only); defaults to 8'),
    generateAudio: z.boolean().optional().describe('defaults to true'),
    variants: z.number().int().min(1).max(4).optional().describe('takes at once, defaults to 1'),
    firstFrameAssetId: z.string().optional(),
    lastFrameAssetId: z.string().optional(),
    cameraPhrases: z.array(z.string()).optional().describe('English camera-movement phrases, e.g. "Slow cinematic dolly in toward the subject."'),
    draft: z.boolean().optional().describe('Seedance 2.5 only: a 480p draft that finish_draft can render again as the same shot in 1080p or 4K within 14 days. Billed as an ordinary 480p take. With draft, model defaults to 2.5 and resolution to 480p'),
  },
  RENDERS,
  async (args) => {
    const s = await api('/api/state');
    const scene = s.scenes.find((sc) => sc.id === args.sceneId);
    if (!scene) throw new Error(`Scene ${args.sceneId} not found — check against studio_overview.`);
    const { characterIds, mentionIds } = parseMentions(s, scene.projectId, args.prompt);
    /* A draft belongs to one model (the one with draftMode — 2.5 today), so a draft that
       names none takes that one: the studio's default (2.0) would be refused on the spot. A
       model named explicitly goes out as asked — the studio says what is wrong with it
       better than a silent swap would. */
    const draftModel = args.draft ? s.config.models.find((m) => m.draftMode) : null;
    if (args.draft && !draftModel) throw new Error('This studio has no model that shoots drafts.');
    // the studio's own default, the one estimate_cost quotes — not an id written in here
    const modelId = args.model || draftModel?.id
      || s.config.models.find((m) => m.default)?.id || 'dreamina-seedance-2-0-260128';
    /* Veo, Omni and most Kling models have no adaptive ratio and refuse the take rather than
       clamp it, so the default follows the chosen engine instead of failing every first
       attempt (Kling 4.0 and 4.0 Flash list adaptive and keep it). */
    const picked = s.config.models.find((m) => m.id === modelId);
    const defaultRatio = picked?.ratios && !picked.ratios.includes('adaptive') ? '16:9' : 'adaptive';
    const tasks = await paidCall('/api/generate', {
      projectId: scene.projectId,
      sceneId: args.sceneId,
      prompt: args.prompt,
      cameraPhrases: args.cameraPhrases || [],
      variants: args.variants || 1,
      model: modelId,
      firstFrameId: args.firstFrameAssetId || null,
      lastFrameId: args.lastFrameAssetId || null,
      mentionIds,
      characterIds,
      ratio: args.ratio || defaultRatio,
      // a draft left without a size gets the studio's — 480p, the only one drafts have
      resolution: args.resolution || (args.draft ? undefined : '720p'),
      duration: args.duration ?? 8,
      generateAudio: args.generateAudio ?? true,
      draft: args.draft,
    });
    /* POST /api/generate answers with slimTask, which strips resolvedPrompt — so this
       field was always empty and the agent never saw what its @mentions turned into.
       The single-task route keeps it; one extra call is cheap next to a render. */
    let resolved = tasks[0]?.resolvedPrompt;
    if (!resolved && tasks[0]?.id) {
      resolved = await api(`/api/tasks/${encodeURIComponent(tasks[0].id)}`).then((t) => t.resolvedPrompt).catch(() => undefined);
    }
    return text({
      tasks: tasks.map(brief),
      resolvedPrompt: resolved,
      hint: args.draft
        ? 'A 480p draft; it renders in 1–3 min — check take_status. Judge it on content, not sharpness: its mistakes carry into the final. Once it succeeds, finish_draft renders the same shot in 1080p or 4K (within 14 days).'
        : 'Render takes 1–3 min. Check take_status; the video is saved locally automatically.',
    });
  }
);

server.tool(
  'finish_draft',
  "Finish a Seedance 2.5 draft (a take shot with generate_video draft: true) in 1080p or 4K. The model renders the SAME shot again at full size: composition, camera path, blocking, timing, faces and sound carry over, fine detail is drawn again — and so are the draft's mistakes. A new 1080p take gives a different video; an upscale works from the draft's pixels alone. Billed as an ordinary take of that size and of the draft's length on 2.5 — about $2.84 per 5 s at 16:9 in 1080p, $4.57 in 4K, at list price on the account's own key. Quote it with estimate_cost once the draft has succeeded (its values are the real ones then): model 2.5, the resolution you finish in, and duration, ratio and referenceVideoSec from the draft's take_status; its payer is this account's current one, while a final is paid the way its draft was (below); for a draft in a team's project give projectId too, and the payer is the team. The final is a new take in the draft's scene; the draft stays. Possible for 14 days after the draft, and paid the way the draft was: a draft shot from the balance is finished from the balance, one shot on the account's own BytePlus key needs that key; in a team's project both are the team's. A draft has one live final at a time: calling this again returns that final instead of paying twice, while a failed or deleted final can be finished again — and is paid again.",
  {
    taskId: z.string().describe('id of the draft take (from generate_video, take_status or scene_takes)'),
    resolution: z.enum(['1080p', '4K']).optional().describe('Size of the final: 1080p (the default) or 4K'),
  },
  // not idempotent: a final is recorded only once the vendor answers, so a create the studio gave up
  // on after the vendor took it leaves no final behind — and a retry pays again
  RENDERS,
  async ({ taskId, resolution }) => {
    /* The list rather than /api/tasks/:id: it asks the vendors first, so a draft that has
       only just finished is already "succeeded" when the studio judges the finish. */
    const tasks = await api('/api/tasks');
    const draft = tasks.find((t) => t.id === taskId) || tasks.find((t) => t.reshotIds?.includes(taskId));
    if (!draft) throw new Error('Take not found.');
    try {
      // the draft's id and the final's size are the whole request; the studio needs the project to file it.
      // No size, no field: a studio from before 4K finishes in 1080p and knows nothing of it
      const made = await paidCall('/api/generate', { projectId: draft.projectId, finishOfTaskId: taskId, ...(resolution ? { resolution } : {}) });
      return text({
        tasks: made.map(brief),
        finishOf: taskId,
        // the size the studio actually took: a studio from before 4K renders 1080p whatever was asked
        hint: `The final renders in ${made[0]?.params?.resolution || '1080p'} — usually within a couple of minutes. Check take_status.`,
      });
    } catch (e) {
      /* One live final per draft is the studio's rule alone, and its refusal names that
         final — for a repeat after a timeout and for a finish that got there first alike.
         Not decided here from the list as well: this file is copied out (npm,
         /mcp-server.cjs) and never updates itself, so a copy of the rule would keep its own
         idea of a live final after the studio's has changed. */
      if (e.code === 'DRAFT_ALREADY_FINISHED' && e.body?.final) {
        return text({
          tasks: [brief(e.body.final)],
          finishOf: taskId,
          alreadyFinished: true,
          hint: 'This draft already has a final — nothing new was rendered or billed. Check take_status.',
        });
      }
      throw e;
    }
  }
);

/* A local studio in this very folder → the file on disk; anything else → its URL. The url
   and the header are separate fields on purpose: glued into one string the value stops
   being a URL, and a curl built from it fails to parse before it ever asks for the file. */
function mediaLocation(webPath) {
  if (!webPath) return null;
  if (isLocalStudio && STUDIO_DIR) return { file: path.join(STUDIO_DIR, 'data', webPath.replace(/^\//, '')) };
  const url = STUDIO_URL + webPath;
  const auth = STUDIO_TOKEN ? 'Bearer <STUDIO_TOKEN>'
    : STUDIO_PASSWORD ? 'Basic <base64(":" + STUDIO_PASSWORD)>' : null;
  return auth ? { url, auth } : { url };
}

/* Three.js films (WEB-599): the person's own code, written here with them, drawn on the studio's cards. */
const FILM_SIDES = { '720p': 720, '1080p': 1080, '1440p': 1440, '4K': 2160 };
const FILM_ID = z.string().regex(/^flm_[0-9a-f]{16}$/, 'a film id from check_film: flm_…');
server.tool(
  'check_film',
  `Send a film made of code — a web page that draws itself with Canvas 2D, SVG, CSS, Three.js, PixiJS or anything else — to the studio and have it checked — the step before render_film, free. The studio does not write or change the film: it draws the page frame by frame on its graphics cards, much faster than a laptop, and joins the frames and the soundtrack into an MP4. The answer is the price of the render, any problems, and a picture with a dozen moments of the film to look at.
What the page needs: everything of its own is inside the folder (node_modules is not sent), and from the internet it takes only libraries and fonts of public CDNs — cdn.jsdelivr.net, unpkg.com, esm.sh, cdnjs.cloudflare.com, Google Fonts; every other address is closed there, and the film's length is known. Best is one object on the page: window.longtake = { duration: 180, fps: 30, width: 1080, height: 1920, audio: 'mix.mp3', ready: promise, render(t) { … } } — render(t) draws the moment t (seconds) on the page's canvas and may return a canvas or ImageData (a page without a canvas, or with HTML over it, is taken as it looks); with it any second is drawn at once, on several cards in parallel. Without render(t) the page's own requestAnimationFrame loop is stepped frame by frame from zero, which works but costs more. The page's clock, timers and Math.random are the studio's: the same second always looks the same. The soundtrack is one file mixed in advance; sound the page plays by itself is not recorded. window.LONGTAKE_RENDER is true there, so the page can skip a start screen and draw at full quality.`,
  {
    projectId: z.string(),
    folder: z.string().describe('absolute path to the folder of the built film: the page and the files it loads, nothing else'),
    entry: z.string().optional().describe('the page that opens the film, relative to the folder; index.html when left out'),
    name: z.string().optional().describe('the film\'s name, shown on its take; the <title> of the page when left out'),
    durationSec: z.number().positive().max(1200).optional().describe('only when the page does not say it in window.longtake'),
    fps: z.number().int().min(1).max(60).optional(),
    width: z.number().int().min(16).max(3840).optional(),
    height: z.number().int().min(16).max(3840).optional(),
    audio: z.string().optional().describe('the soundtrack file, relative to the folder'),
    resolution: z.enum(['own', ...Object.keys(FILM_SIDES)]).optional().describe('the size the studio draws the film in, by the smaller side, whatever its code says; own — the size the code names. Left out: as it was last chosen for this film, else own. Three.js, SVG and CSS are drawn sharp in any of them; a page that draws on a 2D canvas has to take its size from window.LONGTAKE_SIZE ({ width, height }, undefined when nothing was chosen). A larger picture costs more'),
    hdr: z.boolean().optional().describe('true — beside the usual MP4 make a second one in 10-bit HDR, where lamps, fire and the sun are brighter than white. It works for a film drawn on a canvas, by lights and colors above 1 — on a 2D canvas such a color is written color(srgb 3 2 0.9); it costs more. Left out: as it was last chosen for this film, else no. Offer it, do not turn it on by yourself'),
    basedOn: z.string().optional().describe('the id of the finished take this film is a corrected version of: only what changed is drawn and paid for, the rest is kept from that take'),
    changed: z.array(z.object({ from: z.number().min(0), to: z.number().min(0) })).max(200).optional().describe('with basedOn: the stretches you know you changed, in seconds. The studio compares the film with the take every second or two and adds what it finds, but a change shorter than that is known only from you'),
    fixedNotes: z.array(z.string()).max(100).optional().describe('with basedOn: ids of the notes (from film_notes) this version answers; they are ticked off in the new take'),
  },
  RENDERS,
  async ({ projectId, folder, entry, name, durationSec, fps, width, height, audio, resolution, hdr, basedOn, changed, fixedNotes }) => {
    const found = readFilmFolder(folder, entry);
    const film = await api('/api/films', {
      method: 'POST',
      body: JSON.stringify({
        projectId, name: name || found.title || path.basename(path.resolve(folder)), entry: found.entry, duration: durationSec, fps, width, height, audio, basedOn, changed, fixed: fixedNotes, hdr,
        side: resolution && (FILM_SIDES[resolution] || null),
        files: found.files.map(({ path: p, size, sha }) => ({ path: p, size, sha })),
      }),
    });
    const sent = film.missing?.length || 0;
    return filmAnswer(await sendFilmFiles(film, found.files), {
      filesSent: sent, filesAlreadyThere: found.files.length - sent,
      notSent: found.left.length ? [...found.left.slice(0, 20), ...(found.left.length > 20 ? [`…and ${found.left.length - 20} more`] : [])] : undefined,
    });
  },
);
server.tool('film_status', 'What the check of a film found: its state (checking, ready, problems), the price of the render, the problems, and a picture with a dozen moments of it. Waits up to 45 seconds while the check runs.', { filmId: FILM_ID }, READS, async ({ filmId }) => filmAnswer(await api(`/api/films/${encodeURIComponent(filmId)}`)));
server.tool(
  'film_notes',
  `The person's notes on a finished film made of code: what to change at which second. Without takeId — the newest film with unanswered notes. Fix them in the code, then call check_film with basedOn: the take's id, changed: the seconds you touched and fixedNotes: the ids of the notes you answered.`,
  { takeId: TASK_ID.optional() },
  READS,
  async ({ takeId }) => {
    const takes = (await api('/api/tasks')).filter((t) => t.engine === 'threejs' && t.status === 'succeeded');
    const open = (t) => (t.filmNotes || []).filter((n) => !n.done);
    const t = takeId ? takes.find((x) => x.id === takeId) : takes.find((x) => open(x).length);
    if (!t) return text(takeId ? 'No finished film with this id.' : 'No film has unanswered notes.');
    return text({ takeId: t.id, take: t.takeNo, film: t.prompt, projectId: t.projectId, sceneId: t.sceneId, durationSec: t.params?.duration, notes: open(t).map(({ id, at, text: words }) => ({ id, atSec: at, text: words })) });
  },
);
server.tool(
  'render_film',
  'Render a checked film: it becomes a take in the scene, drawn on several cards at once and paid from the balance. Costs real money: call it only after the person has seen the price from check_film and said yes to it. The price is fixed — it does not grow if the render takes longer, and it comes back whole if the studio cannot finish the film. Then follow the take with take_status (progress goes from 0 to 1).',
  {
    filmId: FILM_ID,
    sceneId: z.string(),
    priceUSD: z.number().positive().describe('the price check_film named and the person agreed to, e.g. 3.07; the studio refuses any other'),
  },
  RENDERS,
  async ({ filmId, sceneId, priceUSD }) => text(await paidCall(`/api/films/${encodeURIComponent(filmId)}/render`, { sceneId, priceCents: Math.round(priceUSD * 100) })),
);

server.tool('take_status', "Take status: queued/running/succeeded/failed + video file, last frame, token spend, and what the take was shot as: model, resolution, ratio, duration and referenceVideoSec (seconds of video input it was billed for: its @clips, and for a draft fix and its final the fixed take's own length). A failed take carries error, words to act on, and errorCode when the studio knows the kind: OUTPUT_REFUSED is the provider's filter refusing the finished video — nothing was charged, and the same request mostly gets the same answer. A Seedance 2.5 draft carries draft: true and final — its live final (1080p or 4K), or null; a final carries finishOf, the draft it was made from.", { taskId: z.string() }, READS, async ({ taskId }) => {
  const tasks = await api('/api/tasks');
  // …or a take shot again in its place under another id (reshoot, WEB-547): the studio lists every id it had
  const t = tasks.find((x) => x.id === taskId) || tasks.find((x) => x.reshotIds?.includes(taskId));
  if (!t) throw new Error('Take not found.');
  const p = t.params || {};
  const final = p.draft ? finalOf(tasks, t.id) : undefined;
  // undefined fields drop out of the JSON: a plain take shows none of the draft ones
  return text({
    ...brief(t), error: t.error,
    // a code on the take itself (WEB-91): a refusal that arrives on polling has no request
    // left to answer, so it never reaches the agent through studioError's [CODE] suffix
    errorCode: t.errorCode,
    // what it was shot as — all estimate_cost needs to price a draft's final
    model: t.model, resolution: p.resolution, ratio: p.ratio, duration: p.duration,
    referenceVideoSec: t.inputSeconds,
    draft: p.draft,
    final: p.draft ? (final ? brief(final) : null) : undefined,
    finishOf: t.finishOf,
    videoFile: mediaLocation(t.videoFile),
    hdrFile: t.hdrFile ? mediaLocation(t.hdrFile) : undefined, // a film drawn in HDR: the same film in 10 bits (WEB-607)
    lastFrame: mediaLocation(t.lastFrame),
    progress: t.progress, // a film on the studio's cards: 0 to 1 (WEB-599)
    tokens: t.usage?.total_tokens || null,
  });
});

server.tool('scene_takes', "Scene takes (brief, newest first). A Seedance 2.5 draft is marked draft: true; a draft's final carries finishOf. In a team's project `by` names who shot the take.", { sceneId: z.string() }, READS, async ({ sceneId }) => {
  const tasks = await api('/api/tasks');
  return text(tasks.filter((t) => t.sceneId === sceneId).map((t) => ({
    ...brief(t), starred: t.starred || false,
    draft: t.params?.draft, finishOf: t.finishOf,
    prompt: (t.prompt || '').slice(0, 90),
  })));
});

server.tool('cancel_take', 'Delete a take. A queued BytePlus take is also cancelled at the provider, so its tokens are not burned. Everywhere else this is only a delete: Omni and Kling accept the render when it is created and have no cancel at all, and a take that is already running cannot be called back on any engine — it is paid for and the file is thrown away. In a team\'s project the take goes for the whole team: `by` in scene_takes says whose it is.', { taskId: TASK_ID }, DELETES, async ({ taskId }) => {
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
  return text('Deleted.');
});

server.tool(
  'estimate_cost',
  'Estimate generation cost before running. estimatedUSD is what this account will be charged: from its balance, or — when it shoots on its own key for that provider — the provider\'s list price on that key, which is cheaper; payer says which ("balance" — a top-up may come first, "key", or null when neither can pay), and listUSD is the list price either way. For a take in a team\'s project name the project (projectId): the team pays there, and its price can differ from this account\'s. Seedance is billed in tokens (duration × width × height × 24 / 1024, at a $/M rate that differs per model and resolution); Kling is billed by the second; Gemini Omni is billed in tokens after the render, at a published count per second of video, so its figure is an estimate rather than a bill. A Seedance 2.5 draft (generate_video draft: true) costs exactly a 480p take on 2.5 — price it with that model, not the default; its final (finish_draft) costs a 1080p or 4K take on 2.5 (the size it is finished in) of the draft\'s duration and ratio, plus the draft\'s referenceVideoSec from take_status.',
  {
    resolution: z.enum(['360p', '480p', '720p', '1080p', '4K']),
    ratio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']).optional(),
    durationSec: z.number().int().min(3).max(30),
    variants: z.number().int().min(1).max(4).optional(),
    model: z.enum(MODEL_IDS).optional().describe(MODEL_NOTE),
    projectId: z.string().optional().describe('the project the take is for: the quote names its payer — the team in a team\'s project. Without it the quote is for a project of the account\'s own'),
    referenceVideoSec: z.number().min(0).max(30).optional().describe('total length of the @clips the prompt will reference — billed as input seconds on the cheaper video-input column, and never as fewer than two thirds of durationSec, rounded up (BytePlus\'s minimum; Seedance only)'),
  },
  READS,
  async ({ resolution, ratio, durationSec, variants, model, projectId, referenceVideoSec }) => {
    /* The studio prices it with the formulas it bills by (POST /api/estimate, WEB-387). The
       arithmetic below stays only for a studio from before that route (it answers 404). */
    try {
      return text(await api('/api/estimate', {
        method: 'POST',
        body: JSON.stringify({ model, resolution, ratio, duration: durationSec, variants, projectId, referenceVideoSec }),
      }));
    } catch (e) {
      // a project named and not found is a 404 too: an answer, not a studio without the route (WEB-530)
      if (e.status !== 404 || projectId) return text({ error: e.message });
    }
    const s = await api('/api/state');
  /* The studio's own default, not the first row of the list: the list leads with the
     newest model (2.6) while a take with no model shoots on 2.0 — so an unqualified
     estimate quoted ~1.5x what generate_video would actually spend. */
    const m = s.config.models.find((x) => x.id === model)
      || s.config.models.find((x) => x.default)
      || s.config.models[0];
    /* A price for a render the studio would refuse reads as authoritative as any other,
       and the caller spends the next minute wondering why /api/generate said no. The
       per-branch rate lookups below already stop at a size the model does not have; the
       ceiling on length had nothing checking it at all — 30 s on a 15 s model priced out
       fine. */
    if (m?.resolutions && !m.resolutions.includes(resolution)) return text({ error: noRate(m, resolution) });
    if (m?.maxDuration && durationSec > m.maxDuration) {
      return text({ error: `Cost estimate unavailable — ${m.id} shoots up to ${m.maxDuration} s (asked for ${durationSec}).` });
    }
    /* Not every engine is billed in tokens, and running the BytePlus formula over one that
       is not would quote Seedance's arithmetic for someone else's model. Veo and Kling
       publish a flat rate per second of output — that price is exact, known before the
       render. Kling's sound moves it into another column, and generate_video asks for
       sound by default, so that is the column quoted. */
    if (m?.billing === 'videoSeconds') {
      const rates = m.secondRatesAudio || m.secondRates;
      const rate = m.resolutions?.includes(resolution) ? rates?.[resolution] : null;
      if (!rate) return text({ error: noRate(m, resolution) });
      const seconds = Math.min(m.maxDuration || durationSec, Math.max(m.minDuration || 0, durationSec));
      return text({
        model: m.id, billing: 'per second of video', pricePerSecond: rate, seconds,
        estimatedUSD: Number((rate * seconds * (variants || 1)).toFixed(2)), exact: true,
      });
    }
    /* Omni's bill is in tokens and arrives with the take. Omni 1.2 publishes the count — so
       many video tokens per second of output at each size — and the studio quotes exactly
       that (omniEstimate in server.js, estimateCost in app.js): the same arithmetic here. */
    if (m?.billing === 'videoTokens') {
      const perSecond = m.resolutions?.includes(resolution) ? m.videoTokensPerSecond?.[resolution] : null;
      if (!perSecond) return text({ error: noRate(m, resolution) });
      const seconds = Math.min(m.maxDuration || durationSec, Math.max(m.minDuration || 0, durationSec));
      const tokens = perSecond * seconds;
      return text({
        model: m.id, billing: 'video tokens, a published count per second of output', tokensPerSecond: perSecond, seconds, tokens,
        pricePerMillion: m.videoTokenPrice,
        estimatedUSD: Number(((tokens / 1e6) * (m.videoTokenPrice || 12) * (variants || 1)).toFixed(2)),
        exact: false,
        note: 'The real bill is the usage Google reports with the finished take: this published rate per second (two live takes on 13 Nov 2026 were billed exactly by it) plus the model\'s thinking tokens, under a cent per take.',
      });
    }
    if (m?.billing) {
      return text({ error: `Cost estimate unavailable — ${m.id} is billed as "${m.billing}", which this tool cannot compute. Shoot it and read the take's own cost.` });
    }
    // BytePlus prices some resolutions apart (2.0: 7.7 at 1080p, 4.0 at 4K; 2.5: 11.7 at
    // 1080p, 4.7 at 4K), so take the per-resolution rate when the studio reports one.
    /* A take with reference clips is billed on the video-input column — cheaper per
       million, but the clips' own seconds are paid for on top of the take's. */
    const withVideo = Number(referenceVideoSec) > 0;
    const listRate = withVideo
      ? (m?.videoRates?.[resolution] ?? m?.videoPricePerMillion ?? s.config.priceVideoPerMillion)
      : (m?.rates?.[resolution] ?? m?.pricePerMillion ?? s.config.pricePerMillion);
    // A limited-time provider discount is what the render will actually be billed at while
    // it runs; the studio reports the windows so the estimate cannot quote a stale price.
    const promo = (s.config.promos || []).find((p) =>
      p.models.includes(m?.id)
      && (!p.resolutions || p.resolutions.includes(resolution))
      && Date.now() >= Date.parse(p.from) && Date.now() < Date.parse(p.until));
    const pricePerMillion = promo ? listRate * (1 - promo.off) : listRate;
    // a model may carry its own pixel map (2.5 differs from the 2.0 series at 480p)
    const dims = (m?.pixels || s.config.pixels)?.[resolution]?.[ratio || '16:9'];
    if (!dims) return text({ error: `Cost estimate unavailable — the studio did not report pixel dimensions for ${resolution}/${ratio || '16:9'} (update the studio).` });
    const [w, h] = dims;
    /* BytePlus bills a take with video on the input at no fewer input seconds than
       ⌈durationSec × inputFloor⌉ (2/3 on the 2.0 and 2.5 series, a field of the model record): the
       same floor as the studio's billedInputSeconds, so a short clip is not quoted below the bill. */
    const clipSec = Number(referenceVideoSec) || 0;
    const billedInputSec = clipSec > 0 && m?.inputFloor ? Math.max(Math.ceil(durationSec * m.inputFloor), clipSec) : clipSec;
    const tokens = Math.round((billedInputSec + durationSec) * w * h * 24 / 1024);
    const cost = (tokens / 1e6) * pricePerMillion * (variants || 1);
    return text({
      tokens, estimatedUSD: Number(cost.toFixed(2)), pricePerMillion, model: m?.id,
      ...(withVideo ? {
        referenceVideoSec,
        ...(billedInputSec > clipSec ? { billedInputSec } : {}),
        note: billedInputSec > clipSec
          ? `Reference clips are billed as input seconds on the video-input column — no fewer than ${billedInputSec} s under a ${durationSec} s take (BytePlus's minimum), so these ${clipSec} s are billed as ${billedInputSec}.`
          : 'Reference clips are billed as input seconds on the video-input column.',
      } : {}),
      ...(promo ? { promo: { off: `${Math.round(promo.off * 100)}%`, until: promo.until, listPricePerMillion: listRate } } : {}),
    });
  }
);

(async () => {
  // stderr is the host's log of this server: the refusal is said once at start, and again by every tool
  if (STUDIO_URL_PROBLEM) console.error(`longtake-mcp: ${STUDIO_URL_PROBLEM}`);
  await server.connect(new StdioServerTransport());
})();
