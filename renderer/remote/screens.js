// The phone's screens beyond the chat (renderer/remote/app.js shows them): Today, Learn,
// Memory, Notes, Inner World, Skills & routines, and the "More" menu. The data comes from
// the computer (main/companiondata.js, /api/data/*): read-only. The page's
// CSP allows no inline styles, so dynamic values go through CSSOM (style.setProperty).
let ctx = null; // { api, el, icon, markdown, toast, send, prefill, showView, AuthError, state, syncBack }

export function initScreens(c) {
  ctx = c;
}

export const TITLES = { today: 'Today', learn: 'Learning', memory: 'Memory', notes: 'Notes', world: 'Inner World', skills: 'Skills & routines', more: 'More' };

// The "More" menu: every screen that isn't a tab, with what it shows (Notes is a tab).
const MORE = [
  ['sched', 'calendar', 'Schedule', 'Your week, from Schedule.md'],
  ['memory', 'brain', 'Memory', 'What she remembers about you, and her stream of observations'],
  ['world', 'world', 'Inner World', 'The village where your personas live'],
  ['skills', 'spark', 'Skills & routines', 'Ready-made workflows to run, and what runs on a schedule'],
];

let renderSeq = 0; // only the latest drawing lands (a quiet refresh must not cover a note opened meanwhile)
let noteOpen = false; // a note is shown in the panel (openNote) instead of the Notes list
let backHandler = null; // Android Back on the screen shown: { view, run } (a note → the list, a building → outside)
export const hasScreenBack = (view) => Boolean(backHandler && backHandler.view === view);
export function screenBack() {
  const h = backHandler;
  backHandler = null;
  h?.run();
  ctx.syncBack?.();
  return Boolean(h);
}

/**
 * Renders screen `view` into `box`. `quiet`: a refresh because the data changed on the computer
 * (app.js data.changed): no "Loading…", the scroll position and open sections stay, and a failure
 * keeps what is shown.
 */
export async function render(view, box, { quiet = false } = {}) {
  const { el } = ctx;
  const seq = ++renderSeq;
  if (!quiet) {
    stopWorld();
    noteOpen = false;
    backHandler = null;
    box.replaceChildren(el('div', { class: 'panel-loading muted' }, 'Loading…'));
  }
  try {
    const node = await SCREENS[view]();
    if (ctx.state.view !== view || seq !== renderSeq) return; // moved on meanwhile
    if (quiet) {
      if (busy(view)) return; // started typing or opened a note while it loaded
      const open = openSections(box);
      const top = box.scrollTop;
      box.replaceChildren(...[node].flat());
      reopen(box, open);
      box.scrollTop = top;
      return;
    }
    box.replaceChildren(...[node].flat());
    box.scrollTop = 0;
    enter(box);
  } catch (err) {
    if (quiet || seq !== renderSeq) return;
    if (err instanceof ctx.AuthError || ctx.state.view !== view) return;
    // The computer is out of reach: say so, and offer to try again (it also comes back by itself on reconnect).
    if (err instanceof ctx.NetError) {
      box.replaceChildren(el('div', { class: 'panel-empty panel-offline' }, ctx.icon('unlink'), el('h3', {}, 'Your computer is out of reach'), el('p', { class: 'muted' }, `${TITLES[view] || 'This screen'} comes from your computer. It shows up again as soon as the link is back.`), el('button', { class: 'btn', type: 'button', onclick: () => render(view, box) }, 'Try again')));
      return;
    }
    // The computer's own words when it answered with an error (app.js api: fromServer); a script error
    // on this device in a plain sentence, its text under Details.
    const said = err?.fromServer ? el('p', { class: 'muted' }, err.message) : [el('p', { class: 'muted' }, 'Something went wrong while drawing it on this device.'), details(err)];
    box.replaceChildren(el('div', { class: 'panel-empty panel-offline' }, el('h3', {}, 'This screen didn’t load'), said, el('button', { class: 'btn', type: 'button', onclick: () => render(view, box) }, 'Try again')));
  }
}

const SCREENS = { today, learn, memory, notes, world, skills, more };

// The panel was left (the chat or the schedule shown): the village, and its room
// stop drawing. Their canvases stay in the hidden panel, so their own isConnected check never fires;
// showing the screen again renders it afresh, which starts them again.
export function stopLive() {
  stopWorld();
}

/**
 * The user is in the middle of something on `view`, so a change on the computer must not redraw it:
 * reading a note, or typing (a search with text in it counts: its results would go).
 */
export function busy(view) {
  if (view === 'notes' && noteOpen) return true;
  const panel = document.querySelector('#panel');
  const a = document.activeElement;
  if (panel && a && panel.contains(a) && a.matches('input, textarea, select')) return true;
  return [...(panel?.querySelectorAll('input.search') || [])].some((i) => i.value.trim());
}

// Open <details> (topics, memories) by their summary's text, so a refresh doesn't fold them up again.
const openSections = (box) => new Set([...box.querySelectorAll('details[open] > summary')].map((s) => s.textContent));
function reopen(box, open) {
  if (!open.size) return;
  for (const s of box.querySelectorAll('details > summary')) if (open.has(s.textContent)) s.parentElement.open = true;
}

// The desktop's view opening (renderer/js/hud.js): a beam crosses the screen and its cards cascade in.
// Only with the HUD on (styles.css .fx-hud .panel.enter); the CSS stops it under reduced motion.
function enter(box) {
  [...box.children].forEach((n, i) => n.style?.setProperty('--i', String(Math.min(i, 8))));
  box.classList.remove('enter');
  void box.offsetWidth; // restart the animation
  box.classList.add('enter');
}

// --------------------------------------------------------------- helpers
const card = (title, ...children) => ctx.el('section', { class: 'card' }, title ? ctx.el('h3', {}, title) : null, ...children);
// An empty screen: an icon in a soft ring, what is missing, and the one thing to do about it.
const empty = (text, action, ico) => ctx.el('div', { class: 'panel-empty' }, ico ? ctx.el('div', { class: 'empty-orb', 'aria-hidden': 'true' }, ctx.icon(ico)) : null, ctx.el('p', {}, text), action || null);
const chip = (text, cls = '') => ctx.el('span', { class: `chip ${cls}` }, text);
// A script's own words for a failure (for a report), folded away under the plain sentence.
const details = (err) => ctx.el('details', { class: 'err-details' }, ctx.el('summary', {}, 'Details'), ctx.el('pre', {}, String(err?.message || err || 'Error')));
const ask = (label, message) => ctx.el('button', { class: 'btn ghost small', type: 'button', onclick: () => (ctx.showView('chat'), ctx.send(message)) }, label);
const pct = (node, v) => (node.style.setProperty('--p', `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`), node);
const timeOf = (s) => new Date(s).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// --------------------------------------------------------------- Today
async function today() {
  const { el, api, markdown } = ctx;
  const d = await api('/api/data/today');
  const now = new Date();
  const hello = now.getHours() < 12 ? 'Good morning' : now.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  const upcoming = d.events.filter((e) => e.allDay || new Date(e.end) > now);
  const vocab = (d.decks || []).map((x) => ({ language: x.language, due: (x.dueCount || 0) + (x.newCount || 0) })).filter((x) => x.due);
  const words = vocab.reduce((n, x) => n + x.due, 0);
  // At a glance: three tiles, each opening where that number lives (one with nowhere to go is only a number).
  const glance = (ico, value, label, view, cls) => (view
    ? el('button', { class: `glance ${cls}`, type: 'button', onclick: () => ctx.showView(view) }, ctx.icon(ico), el('b', {}, value), el('small', {}, label))
    : el('div', { class: `glance ${cls}` }, ctx.icon(ico), el('b', {}, value), el('small', {}, label)));
  const out = [
    el('div', { class: 'today-head' }, el('small', {}, now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })), el('h2', {}, hello)),
    el('div', { class: 'glance-row' },
      glance('calendar', String(upcoming.length), upcoming.length === 1 ? 'event left' : 'events left', ctx.state.calendar ? 'sched' : null, 't1'),
      glance('note', String(d.notesToday || 0), d.notesToday === 1 ? 'note today' : 'notes today', 'notes', 't2'),
      glance('learn', String(words), words === 1 ? 'word to review' : 'words to review', 'learn', 't3'),
    ),
  ];
  if (d.handoff) {
    out.push(card('Where we left off', el('p', {}, el('b', {}, d.handoff.topic)), d.handoff.summary ? el('p', { class: 'muted' }, d.handoff.summary) : null, ...(d.handoff.nextSteps || []).map((s) => el('div', { class: 'li' }, '→ ', s)), el('div', { class: 'row' }, ask('Continue', 'Let’s continue where we left off.'))));
  }
  out.push(card('Schedule', ...(upcoming.length ? upcoming.map((e) => el('div', { class: 'today-ev' }, el('b', {}, e.allDay ? 'all day' : timeOf(e.start)), el('span', {}, e.title, e.location ? el('small', {}, ` · ${e.location}`) : null))) : [el('p', { class: 'muted' }, d.events.length ? 'Nothing more today.' : 'Nothing scheduled today.')])));
  if (vocab.length) out.push(card('Vocabulary to review', ...vocab.map((x) => el('button', { class: 'study-row', type: 'button', onclick: () => (ctx.showView('chat'), ctx.send(`Let’s review my ${x.language} vocabulary.`)) }, el('span', { class: 'what' }, el('b', {}, x.language), el('small', {}, `${x.due} to review`)), el('span', { class: 'go' }, 'Review ›')))));
  if (d.shaky.length) out.push(card('Still shaky', ...d.shaky.map((s) => el('div', { class: 'li' }, el('b', {}, `${s.topic}: `), s.text)), el('div', { class: 'row' }, ask('Go over them', 'Help me go over what is still shaky in what I am learning.'))));
  const priorities = filledSections(d.priorities || '');
  if (priorities) out.push(card('Active priorities', el('div', { class: 'md' }, ...htmlOf(markdown(priorities)))));
  else if (d.priorities) out.push(card('Active priorities', el('p', { class: 'muted' }, 'Nothing set yet.'), el('div', { class: 'row' }, ask('Set my priorities', 'Help me set my active priorities.'))));
  return out;
}

// A note's headings that have something under them (a fresh Active Priorities note is only its
// headings), without the note's own title: the card already names it.
function filledSections(md) {
  const lines = String(md).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').split(/\r?\n/);
  const level = (l) => /^(#{1,6})\s/.exec(l)?.[1].length || 0;
  const keep = lines.map((l, i) => {
    const lv = level(l);
    if (!lv) return l.trim() !== '' && !/^<!--.*-->$/.test(l.trim());
    for (let j = i + 1; j < lines.length; j++) {
      const lj = level(lines[j]);
      if (lj && lj <= lv) return false;
      if (!lj && lines[j].trim() && !/^<!--.*-->$/.test(lines[j].trim())) return true;
    }
    return false;
  });
  const out = lines.filter((l, i) => keep[i] || (!l.trim() && i > 0 && keep[i - 1]));
  if (out.length && level(out[0]) === 1) out.shift();
  return out.join('\n').trim();
}

// Sanitized HTML (app.js markdown → DOMPurify) as nodes.
function htmlOf(html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  return [...t.content.childNodes];
}


// --------------------------------------------------------------- Learn
async function learn() {
  const { el, api } = ctx;
  const d = await api('/api/data/learn');
  const out = [];
  if (d.decks.length) {
    out.push(card('Vocabulary', ...d.decks.map((x) => el('div', { class: 'deck' },
      el('div', {}, el('b', {}, x.language), el('small', {}, `${x.total} cards · ${x.mature} known`)),
      pct(el('div', { class: 'bar' }, el('i')), x.total ? x.mature / x.total : 0),
      x.dueCount || x.newCount ? ask(`Review ${x.dueCount + x.newCount}`, `Let’s review my ${x.language} vocabulary.`) : chip('all done', 'ok'),
    ))));
  }
  if (d.topics.length) {
    out.push(...d.topics.map((t) => {
      const det = el('details', { class: 'topic' },
        el('summary', {}, el('b', {}, t.topic), el('span', { class: 'chips' }, chip(`${t.understood.length} understood`, 'ok'), t.shaky.length ? chip(`${t.shaky.length} shaky`, 'warn') : null, t.questions.length ? chip(`${t.questions.length} open`) : null)),
        section('Understood', t.understood),
        section('Shaky', t.shaky),
        section('Misconceptions', t.misconceptions),
        section('Open questions', t.questions),
        el('div', { class: 'row' }, ask('Study this', `Let’s study ${t.topic}.`), ask('Quiz me', `/teach-back ${t.topic}`)),
      );
      return det;
    }));
  }
  if (!out.length) return empty('Nothing tracked yet. Learn something with her and she keeps track of what you understood.', ask('Let’s study', 'Let’s study.'), 'learn');
  return out;
}

const section = (title, items) => (items?.length ? ctx.el('div', { class: 'sec' }, ctx.el('small', {}, title), ...items.map((x) => ctx.el('div', { class: 'li' }, x))) : '');

// --------------------------------------------------------------- Memory
async function memory() {
  const { el, api } = ctx;
  const search = el('input', { class: 'input search', type: 'search', placeholder: 'Search memories', 'aria-label': 'Search memories' });
  const list = el('div', { class: 'mem-list' });
  const stream = el('div', {});
  const load = async () => {
    const { memories } = await api(`/api/data/memories${search.value.trim() ? `?q=${encodeURIComponent(search.value.trim())}` : ''}`);
    list.replaceChildren(...(memories.length ? memories.map((m) => el('details', { class: 'mem' }, el('summary', {}, el('b', {}, m.title), chip(m.category || 'note')), el('p', {}, m.content), el('small', { class: 'muted' }, new Date(m.updated).toLocaleDateString()))) : [search.value ? el('p', { class: 'muted center' }, 'No match.') : empty('No memories yet. Tell her about yourself, and what matters is kept here.', null, 'brain')]));
  };
  let t;
  search.addEventListener('input', () => (clearTimeout(t), (t = setTimeout(load, 300))));
  await load();
  api('/api/data/stream').then((s) => {
    if (s.off || !s.records.length) return;
    stream.replaceChildren(card('Memory stream', el('p', { class: 'muted' }, 'Small observations she noted, and the insights she drew from them.'), ...s.records.slice(0, 30).map((r) => el('div', { class: `stream ${r.kind === 'reflection' ? 'insight' : ''}` }, el('small', {}, `${new Date(r.at).toLocaleDateString()} · ★${r.importance}${r.kind === 'reflection' ? ' · insight' : ''}`), el('div', {}, r.text)))));
  }).catch(() => {}); // a missed refresh is redone on the next show
  return [search, list, stream];
}

// --------------------------------------------------------------- Notes
async function notes() {
  const { el, api } = ctx;
  const search = el('input', { class: 'input search', type: 'search', placeholder: 'Search notes', 'aria-label': 'Search notes' });
  const list = el('div', { class: 'note-list' });
  const load = async () => {
    const q = search.value.trim();
    const { notes: items } = await api(`/api/data/notes${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    const meta = (n) => [n.modified ? new Date(n.modified).toLocaleDateString() : '', n.folder && n.folder !== '/' && n.folder !== 'Notes' ? n.folder : '', ...(n.tags || []).map((t) => `#${t}`)].filter(Boolean).join(' · ');
    list.replaceChildren(...(items.length ? items.map((n) => el('button', { class: 'note-row', type: 'button', onclick: () => openNote(n.path) }, el('b', {}, n.pinned ? '📌 ' : '', n.title), n.snippet ? el('span', { class: 'note-snip' }, n.snippet) : null, el('small', {}, meta(n)))) : [q ? el('p', { class: 'muted center' }, 'No match.') : empty('No notes yet. Write one in the Notes view on your computer.', null, 'note')]));
  };
  let t;
  search.addEventListener('input', () => (clearTimeout(t), (t = setTimeout(load, 300))));
  await load();
  return [search, list];
}

async function openNote(path) {
  const { el, api, markdown } = ctx;
  const box = document.querySelector('#panel');
  renderSeq++; // a refresh of the list still loading must not cover the note
  noteOpen = true;
  backHandler = { view: 'notes', run: () => ctx.showView('notes') };
  ctx.syncBack?.();
  box.replaceChildren(el('div', { class: 'panel-loading muted' }, 'Opening…'));
  try {
    const n = await api(`/api/data/note?path=${encodeURIComponent(path)}`);
    const body = n.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    box.replaceChildren(
      el('button', { class: 'btn ghost small back', type: 'button', onclick: () => ctx.showView('notes') }, '‹ All notes'),
      el('article', { class: 'note md' }, el('h2', {}, n.title), el('small', { class: 'muted' }, `${n.path} · ${new Date(n.modified).toLocaleString()}`), ...htmlOf(markdown(body.replace(/^#\s+(.+)\r?\n/, (m, t) => (t.trim().toLowerCase() === n.title.trim().toLowerCase() ? '' : m)).replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_m, a, b) => `[${b || a}](#note:${encodeURIComponent(a.trim())})`)))),
      el('div', { class: 'row center' }, ask('Ask about this note', `About my note "${n.title}": `)),
    );
    box.scrollTop = 0;
    // [[Links]] open the note they name (found by its title).
    box.querySelector('article.note')?.addEventListener('click', async (e) => {
      const a = e.target.closest('a[href^="#note:"]');
      if (!a) return;
      e.preventDefault();
      const name = decodeURIComponent(a.getAttribute('href').slice(6)).split('/').pop();
      const { notes: hits } = await api(`/api/data/notes?q=${encodeURIComponent(name)}`).catch(() => ({ notes: [] }));
      const hit = hits.find((x) => x.title.toLowerCase() === name.toLowerCase());
      if (hit) openNote(hit.path);
      else ctx.toast(`No note called “${name}” yet`);
    });
  } catch (err) {
    if (err instanceof ctx.AuthError) return;
    box.replaceChildren(err?.fromServer || err instanceof ctx.NetError ? empty(err.message) : empty('This note couldn’t be shown on this device.', details(err)));
  }
}

// --------------------------------------------------------------- Skills & routines
async function skills() {
  const { el, api } = ctx;
  const [{ skills: list }, { routines }] = await Promise.all([api('/api/data/skills'), api('/api/data/routines')]);
  return [
    card('Skills', el('p', { class: 'muted' }, list.length ? 'Tap one to start it in the chat.' : 'No skills yet. Add or import them in the Skills view on your computer.'), ...list.map((s) => el('button', { class: 'note-row', type: 'button', onclick: () => (ctx.showView('chat'), ctx.prefill(`/${s.slug} `)) }, el('b', {}, `/${s.slug}`), el('small', {}, s.description || s.name)))),
    routines.length ? card('Routines', ...routines.map((r) => el('div', { class: 'li' }, el('b', {}, r.name), el('small', { class: 'muted' }, ` · ${r.enabled ? r.when || '' : 'paused'}${r.lastRun ? ` · last ${new Date(r.lastRun).toLocaleString()}` : ''} `), ROUTINE_CHIP.has(r.lastStatus) ? chip(...ROUTINE_CHIP.get(r.lastStatus)) : null))) : '',
  ];
}

// How the last run went, as on the desktop (a good run needs no chip). A Map: a status is never read
// off Object.prototype.
const ROUTINE_CHIP = new Map(Object.entries({ error: ['failed', 'bad'], skipped: ['skipped', 'warn'], waiting: ['waiting', 'warn'], interrupted: ['cut off', 'warn'], running: ['running', ''], stopped: ['stopped', ''] }));

// --------------------------------------------------------------- More
// In the Android app: a newer APK than this one is out (the computer checks GitHub, /api/info `update`).
function appUpdate() {
  const { el } = ctx;
  const u = ctx.state.info?.update;
  const mine = window.NexusAndroid?.appVersion?.();
  const v = (s) => String(s || '').split('.').map(Number);
  const newer = (a, b) => {
    const [x, y] = [v(a), v(b)];
    for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    return false;
  };
  if (!u?.android || !mine || !/^\d+\.\d+\.\d+$/.test(mine) || !newer(u.version, mine)) return null;
  return el('section', { class: 'card app-update' }, el('h3', {}, `Siren ${u.version} for Android`), el('p', { class: 'muted' }, `You have ${mine}. Download the new app and install it over this one (your pairing stays).${u.wear ? ' The watch app is on the same release page.' : ''}`), el('a', { class: 'btn primary', href: u.android, target: '_blank', rel: 'noopener' }, '⬇ Download'), u.page ? el('a', { class: 'btn ghost', href: u.page, target: '_blank', rel: 'noopener' }, 'Release page') : null);
}

async function more() {
  const { el, icon } = ctx;
  const update = appUpdate();
  return [...(update ? [update] : []), el('div', { class: 'more-grid' }, ...MORE.filter(([v]) => v !== 'sched' || ctx.state.calendar).map(([v, ico, title, desc], i) => el('button', { class: `more-tile t${(i % 4) + 1}`, type: 'button', onclick: () => ctx.showView(v) }, el('span', { class: 'tile-ico' }, icon(ico)), el('b', {}, title), el('small', {}, desc))))];
}

// --------------------------------------------------------------- Inner World
// The same village as on the computer (renderer/js/world/*), drawn here: drag to look around, pinch
// to zoom, tap a building for what it shows of you. Residents stand where their day plan puts them.
let worldLoop = null;
function stopWorld() {
  if (worldLoop) cancelAnimationFrame(worldLoop.raf);
  worldLoop?.off?.();
  worldLoop = null;
}

async function world() {
  const { el, api } = ctx;
  const d = await api('/api/data/world');
  if (!d.vault) return empty('The Inner World needs the vault on the computer.', null, 'world');
  if (!d.enabled) return empty('The village is asleep. Wake it on the computer (World view) and your personas start living there.', null, 'world');
  const [{ buildMap, route, along }, { palette, W, HZ }, scene, { loadSprites, spritesReady }, { seasonOf }, room, where] = await Promise.all([import('/js/world/map.js'), import('/js/world/art.js'), import('/js/world/scene.js'), import('/js/world/sprites.js'), import('/js/world/season.js'), import('/js/world/room.js'), import('/js/world/whereabouts.js')]);
  if (ctx.state.info?.art !== 'drawn') await loadSprites().catch(() => false); // no sprites: the village is drawn in code
  const canvas = el('canvas', { class: 'world-canvas', 'aria-label': 'The village' });
  const info = el('div', { class: 'world-info' });
  const wrap = el('div', { class: 'world-wrap' }, canvas);
  const places = d.places.map((p) => ({ id: p.id, x: p.x, y: p.y, name: p.name, level: p.level }));
  const map = buildMap(places);
  const season = seasonOf(new Date(), { choice: ctx.state.info?.season || 'auto', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const P = palette(season);
  const levels = places.reduce((n, p) => n + p.level, 0);
  const seed = String(d.residents.find((r) => !r.npc)?.id || 'nexus');
  const data = {
    map,
    P,
    places,
    details: { ...d.details, residents: d.residents.map((r) => r.name) },
    interior: null,
    rendered: ctx.state.info?.art !== 'drawn' && spritesReady(),
    homes: Math.min(map.lots?.length || 0, 2 + Math.floor(levels / 2) + Math.max(0, d.residents.filter((r) => !r.npc).length - 1)),
    designs: Object.fromEntries(places.map((p) => [p.id, [...(seed + p.id)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % 2])),
  };
  const TONES = ['c2', 'c3', 'ok', 'warn'];
  const minutes = (t) => {
    const m = String(t || '').match(/^(\d{2}):(\d{2})$/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  // Who is where: the same rules as the desktop (world/whereabouts.js). The active persona walks to
  // the work the chat stream reports (state.worldWork), strolls the village when free.
  const walker = where.createWalker();
  const ring = where.strollOrder(map.sites, places.filter((p) => p.level > 0).map((p) => p.id));
  const LINGER_MS = 6000;
  const roads = new Map(); // the road between two places, found once
  const people = () => {
    const now = new Date();
    const m = now.getHours() * 60 + now.getMinutes();
    const ww = ctx.state.worldWork;
    const live = ww && (!ww.done || Date.now() - ww.done < LINGER_MS) ? ww : null;
    const agent = ctx.agentState ? ctx.agentState() : 'idle';
    const crowd = new Map();
    const out = d.residents.map((r, i) => {
      let w;
      if (r.active) w = agent === 'sleeping' ? { place: 'hearth', activity: 'asleep', asleep: true } : walker.update({ target: where.activeTarget({ live, agentState: agent }), order: ring, now: Date.now() });
      else if (!r.npc) w = where.offDuty(m, i);
      else w = where.byPlan(r.plan, m, minutes, 0);
      const j = (crowd.get(w.place) || 0);
      crowd.set(w.place, j + 1);
      const s = map.sites[w.place] || map.sites.garden;
      let g = { x: s.gx + s.a + 0.7 + (j % 2) * 0.55, y: s.gy + s.b * 0.45 - Math.floor(j / 2) * 0.62 };
      if (w.from && map.sites[w.from]) {
        const f = map.sites[w.from];
        const key = `${w.from}>${w.place}>${j}`;
        if (!roads.has(key)) roads.set(key, route(map, w.from, w.place, { start: { x: f.gx + f.a + 0.7, y: f.gy + f.b * 0.45 }, end: g }));
        g = along(roads.get(key), w.k) || g;
      }
      const wp = W(g.x, g.y, map.hgt(Math.floor(g.x), Math.floor(g.y)) * HZ);
      const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(r.color || '');
      return { r, i, name: r.name, place: w.place, activity: w.activity, asleep: Boolean(w.asleep), x: wp.x, y: wp.y, color: hex ? [1, 2, 3].map((k) => parseInt(hex[k], 16)) : P[TONES[i % 4]], kind: r.active ? 'active' : r.npc ? 'npc' : 'persona', walking: Boolean(w.from), working: Boolean(w.working), thinking: Boolean(w.thinking) };
    });
    return out.filter((p) => !p.asleep);
  };

  // The island's bitmap stays within 4 megapixels and 4096 px a side: sharp enough on a phone or tablet,
  // and within what a mobile GPU holds as one picture (a bigger canvas can go black on some devices).
  const full = scene.bounds();
  const fullW = full.maxX - full.minX;
  const fullH = full.maxY - full.minY;
  const islandScale = (want) => Math.max(0.05, Math.min(want, Math.sqrt(4e6 / (fullW * fullH)), 4096 / Math.max(fullW, fullH)));
  const size = { w: 0, h: 0, dpr: 1 };
  let cam = null;
  let home = null;
  let island = null;
  let selected = null;
  let flight = null; // { from, to, start }: the camera gliding into or out of a building
  let lastDraw = 0;
  const g = canvas.getContext('2d');
  const paint = (scale) => {
    const old = island;
    island = scene.buildIsland(data, scale);
    scene.release(old); // the old bitmap's memory goes at once (a phone has little to spare)
  };
  const resize = () => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    size.dpr = Math.min(window.devicePixelRatio || 1, 2);
    size.w = r.width;
    size.h = r.height;
    canvas.width = Math.round(r.width * size.dpr);
    canvas.height = Math.round(r.height * size.dpr);
    home = scene.fit(size.w, size.h, map);
    cam ||= { ...home };
    paint(islandScale(cam.z * size.dpr));
    return true;
  };
  const draw = (t) => {
    if (!size.w && !resize()) return;
    g.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    const now = new Date();
    const f = { w: size.w, h: size.h, dpr: size.dpr, cam, island, P, t, anim: !matchMedia('(prefers-reduced-motion: reduce)').matches, lite: true, minute: now.getHours() * 60 + now.getMinutes(), weather: scene.weatherOf(d.day?.weather), residents: people(), live: null, busy: d.details?.work?.today };
    scene.frame(g, f);
    scene.labels(g, f, island, { selected });
  };
  // The computer's frame rate setting (innerWorld.fps; 30 unless chosen) on the display's own beat, the
  // camera's glide at full rate. A frame that throws stops the loop and says why, instead of a silent black box.
  const tick = (t) => {
    if (!canvas.isConnected) return stopWorld();
    try {
      if (flight) {
        const k = Math.min(1, (performance.now() - flight.start) / 600);
        const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
        cam = { x: flight.from.x + (flight.to.x - flight.from.x) * e, y: flight.from.y + (flight.to.y - flight.from.y) * e, z: flight.from.z + (flight.to.z - flight.from.z) * e };
        if (k >= 1) ((flight = null), rescale());
      }
      if (flight || gesture || t - lastDraw >= 1000 / (ctx.state.info?.worldFps || 30) - 4) {
        lastDraw = t;
        draw(t);
      }
    } catch (err) {
      stopWorld();
      info.replaceChildren(empty('The village couldn’t be drawn on this device.', [details(err), ask('Tell Siren', `The Inner World screen on my phone failed with: ${err.message}`)]));
      return;
    }
    worldLoop.raf = requestAnimationFrame(tick);
  };

  // Stepping inside a built place (as on the desktop, renderer/js/roomview.js): the room from above
  // opens over the island (/js/world/room.js), its furniture made of your data, the residents who are
  // there now walking between the stations. A double tap or the card's button goes in; the button goes
  // back out. One simulation per place, so the figures stay where they were when you come back.
  const rescale = () => {
    const want = islandScale(cam.z * size.dpr);
    if (Math.abs(want - island.scale) / island.scale > 0.4) paint(want);
  };
  const canEnter = (id) => Boolean(map.sites[id] && places.find((p) => p.id === id)?.level);
  const roomSims = new Map();
  let roomRaf = 0;
  const leaveRoom = () => {
    cancelAnimationFrame(roomRaf);
    wrap.querySelector('.world-room')?.remove();
    wrap.style.removeProperty('height');
  };
  const enter = (id) => {
    if (!canEnter(id)) return;
    leaveRoom();
    data.interior = id;
    selected = id;
    const place = places.find((p) => p.id === id);
    const icon = d.places.find((p) => p.id === id)?.icon || '';
    const sim = roomSims.get(id) || room.createSim();
    roomSims.set(id, sim);
    const lay = room.layout(id, place.level, { details: d.details, residents: d.residents, docs: [], rehearsals: [], scenes: d.day?.scenes || [] });
    const rc = el('canvas', { class: 'world-room-canvas', 'aria-label': 'Inside the building: the residents at work and what the place holds of you' });
    const tipEl = el('div', { class: 'world-room-tip hidden' });
    wrap.append(el('div', { class: 'world-room' }, el('div', { class: 'world-room-head' }, el('b', {}, `${icon} ${place.name}`), el('button', { class: 'btn small', type: 'button', onclick: () => leave() }, '← Step outside')), rc, tipEl));
    // A phone's box takes the room's own shape (its width × the room's proportions, plus the head), set once.
    if (!document.body.classList.contains('wide')) wrap.style.height = `${Math.round(wrap.clientWidth * (room.RH / room.RW) + 44)}px`;
    const rs = { w: 0, h: 0, dpr: 1 };
    const g2 = rc.getContext('2d');
    let actors = [];
    let hover = null;
    let last = 0;
    let lastRoomDraw = 0;
    const anim = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    const resizeRoom = () => {
      const r = rc.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      rs.dpr = Math.min(window.devicePixelRatio || 1, 2);
      rs.w = r.width;
      rs.h = r.height;
      rc.width = Math.round(r.width * rs.dpr);
      rc.height = Math.round(r.height * rs.dpr);
      return true;
    };
    const tickRoom = (t) => {
      if (!rc.isConnected || data.interior !== id) return;
      roomRaf = requestAnimationFrame(tickRoom);
      if (t - lastRoomDraw < 1000 / (ctx.state.info?.worldFps || 30) - 4) return;
      const dt = last ? Math.min(0.1, (t - last) / 1000) : 0;
      last = t;
      lastRoomDraw = t;
      if (!rs.w && !resizeRoom()) return;
      const now = new Date();
      const m = now.getHours() * 60 + now.getMinutes();
      const here = people().filter((p) => p.place === id && !p.walking).map((p) => ({ name: p.name, color: p.color, active: p.kind === 'active', kind: p.kind, activity: p.activity, working: p.working, thinking: p.thinking, asleep: p.asleep }));
      actors = sim.update(here, lay.stations, anim ? dt : 0, t / 1000);
      g2.setTransform(rs.dpr, 0, 0, rs.dpr, 0, 0);
      room.draw(g2, { w: rs.w, h: rs.h, P, t: t / 1000, place: id, level: place.level, name: place.name, stations: lay.stations, actors, floor: lay.floor, open: lay.open, night: m < 6 * 60 || m >= 20 * 60, anim, lite: true, hover });
    };
    // A tap says what a thing holds of you, or what a resident is doing.
    rc.addEventListener('click', (e) => {
      const r = rc.getBoundingClientRect();
      const hit = room.pick(rs.w, rs.h, lay.stations, actors, e.clientX - r.left, e.clientY - r.top);
      hover = hit?.type === 'station' ? hit : null;
      if (!hit) return tipEl.classList.add('hidden');
      tipEl.replaceChildren(el('b', {}, hit.type === 'actor' ? hit.actor.name : hit.station.label || hit.station.kind), ' · ', hit.type === 'actor' ? `${hit.actor.activity || 'here'}${hit.actor.working ? ' (right now)' : ''}` : hit.station.info || '');
      tipEl.classList.remove('hidden');
    });
    roomRaf = requestAnimationFrame(tickRoom);
    showPlace(info, d, id, nav);
    backHandler = { view: 'world', run: leave };
    ctx.syncBack?.();
  };
  const leave = () => {
    if (!data.interior) return;
    backHandler = null;
    leaveRoom();
    data.interior = null;
    showPlace(info, d, selected, nav);
    ctx.syncBack?.();
  };
  const leftBuilding = () => {
    if (!data.interior) return false;
    const s = map.sites[data.interior];
    const c = W(s.gx, s.gy, s.h * HZ + 12);
    return cam.z < home.z * 1.6 || Math.hypot(cam.x - c.x, cam.y - c.y) * cam.z > Math.min(size.w, size.h) * 0.6;
  };
  const nav = { enter, leave: () => leave(), canEnter, inside: () => data.interior };
  let lastTap = { at: 0, id: null };

  // Touch: one finger drags, two pinch; a tap picks a building, a double tap steps inside.
  const pts = new Map();
  let gesture = null;
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    flight = null;
    gesture = { cam: { ...cam }, pts: new Map([...pts].map(([k, v]) => [k, { ...v }])), moved: false };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !gesture) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const [a, b] = [...pts.values()];
    const [a0, b0] = [...gesture.pts.values()];
    if (b && b0) {
      const ratio = Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, Math.hypot(a0.x - b0.x, a0.y - b0.y));
      cam.z = Math.max(home.z * 0.8, Math.min(home.z * 6, gesture.cam.z * ratio));
      gesture.moved = true;
    } else if (a0) {
      const dx = a.x - a0.x;
      const dy = a.y - a0.y;
      if (Math.hypot(dx, dy) > 6) gesture.moved = true;
      cam.x = gesture.cam.x - dx / cam.z;
      cam.y = gesture.cam.y - dy / cam.z;
    }
    if (gesture.moved && leftBuilding()) leave({ fly: false });
  });
  const end = (e) => {
    const wasTap = gesture && !gesture.moved && pts.size === 1 && cam; // before the first frame there is no camera to tap through
    pts.delete(e.pointerId);
    if (wasTap) {
      const r = canvas.getBoundingClientRect();
      const p = scene.toWorld(cam, size.w, size.h, { x: e.clientX - r.left, y: e.clientY - r.top });
      const hit = Object.entries(island.hits).find(([, b]) => p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1);
      selected = hit ? hit[0] : null;
      const double = selected && lastTap.id === selected && performance.now() - lastTap.at < 400;
      lastTap = { at: performance.now(), id: selected };
      if (double && canEnter(selected)) enter(selected);
      else showPlace(info, d, selected, nav);
    }
    gesture = pts.size ? { cam: { ...cam }, pts: new Map([...pts].map(([k, v]) => [k, { ...v }])), moved: true } : null;
    if (cam && island) rescale(); // a touch before the first frame has nothing to rescale yet
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  // The canvas follows its box (a tablet's side pane, rotation, split screen), not only the window.
  const onResize = () => size.w && resize();
  let ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(onResize);
    ro.observe(wrap);
  } else window.addEventListener('resize', onResize);
  worldLoop = { raf: 0, off: () => (cancelAnimationFrame(roomRaf), ro ? ro.disconnect() : window.removeEventListener('resize', onResize), scene.release(island)) };
  worldLoop.raf = requestAnimationFrame(tick);

  showPlace(info, d, null, nav);
  return [wrap, info];
}

// Below the village: today, or the building you tapped.
function showPlace(box, d, id, nav) {
  const { el } = ctx;
  const p = d.places.find((x) => x.id === id);
  if (!p) {
    const day = d.day;
    box.replaceChildren(
      day ? card(`${day.weekday}${day.weather ? ` · ${day.weather}` : ''}`, el('p', {}, day.summary), ...(day.news || []).map((n) => el('div', { class: 'li' }, `🏗 ${n}`))) : card('A new day', el('p', { class: 'muted' }, 'Today hasn’t been written yet.')),
      card('Residents', ...d.residents.map((r) => el('div', { class: 'li' }, el('b', {}, `${r.name}${r.active ? ' ★' : ''}`), el('small', { class: 'muted' }, ` · ${r.mood ? `${r.mood} · ` : ''}${r.npc ? 'villager' : 'persona'}`)))),
      day?.scenes?.length ? card('Scenes', ...day.scenes.map((s) => el('details', { class: 'mem' }, el('summary', {}, el('b', {}, s.title || 'A moment'), el('small', { class: 'muted' }, ` ${s.time}`)), ...s.lines.map((l) => el('div', { class: 'li' }, el('b', {}, `${l.who}: `), l.text)), s.outcome ? el('p', { class: 'muted' }, s.outcome) : null))) : '',
      el('p', { class: 'muted center' }, 'Tap a building to see what it shows of you.'),
    );
    return;
  }
  const inside = nav?.inside() === id;
  const door = !nav ? '' : inside ? el('button', { class: 'btn small', type: 'button', onclick: () => nav.leave() }, '← Step outside') : nav.canEnter(id) ? el('button', { class: 'btn primary small', type: 'button', onclick: () => nav.enter(id) }, '🚪 Step inside') : el('small', { class: 'muted' }, 'Not built yet: nothing to step into.');
  box.replaceChildren(
    card(`${p.icon || ''} ${p.name}`, el('small', { class: 'muted' }, `${p.stage}${p.level ? ` · level ${p.level} of 3` : ''}`), el('p', {}, p.about), el('p', { class: 'muted' }, el('b', {}, 'Grows with: '), p.hint), el('div', { class: 'row' }, door)),
    el('button', { class: 'btn ghost small', type: 'button', onclick: () => (inside && nav.leave(), showPlace(box, d, null, nav)) }, '‹ The day'),
  );
}
