(() => {
  'use strict';

  const COLORS = ['blue', 'yellow', 'green', 'red', 'purple', 'orange', 'teal', 'gray'];
  const NEW_SHEET_ROWS = 30;
  const MIN_WIDTH = 70;
  const MAX_WIDTH = 800;
  const MIN_HEIGHT = 26;
  const MAX_HEIGHT = 500;
  const MAX_VALUES = 300;  // most values listed in a filter
  const UNDO_LIMIT = 200;
  const PAGE = 1000;       // rows per read: Supabase returns at most this many at a time
  const WRITE_CHUNK = 500;
  const RECHECK_MS = 60_000;

  const $ = (id) => document.getElementById(id);
  const { url = '', key = '' } = window.SHEET_CONFIG || {};
  const db = url && key ? window.supabase.createClient(url, key) : null;

  /* ---------- data ----------
     Six kinds of record, each a Map of id -> value. Columns and rows are only ever
     marked deleted, so undo works and nobody's cells are lost. Every month is a sheet
     of its own, with its own columns and rows.
       sheet   'main'        -> { title }
       month   '2026-12'     -> true
       column  id            -> { month, name, width, options, position, deleted, format }
       row     id            -> { month, position, deleted, height }
       cell    'row:column'  -> text
       look    'row:column'  -> formatting that differs from the column's            */

  const KINDS = ['sheet', 'month', 'column', 'row', 'cell', 'look'];
  const WRITE_ORDER = ['sheet', 'column', 'row', 'cell', 'look']; // cells need their row and column first
  const data = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
  const revs = new Map();     // 'kind id' -> newest version number seen from the server
  const pending = new Map();  // 'kind id' -> [kind, id] changed here, not yet confirmed by the server

  // Formatting: what each setting is when nobody has set it, and which values are allowed.
  const isColor = (v) => v === '' || (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v));
  const isFlag = (v) => typeof v === 'boolean';
  const LOOK = {
    b: [false, isFlag], i: [false, isFlag], u: [false, isFlag], s: [false, isFlag],
    size: [14, (v) => Number.isInteger(v) && v >= 8 && v <= 60],
    color: ['', isColor], fill: ['', isColor],
    h: ['left', (v) => ['left', 'center', 'right'].includes(v)],
    v: ['middle', (v) => ['top', 'middle', 'bottom'].includes(v)],
    wrap: [false, isFlag],
  };
  const PLAIN = Object.fromEntries(Object.entries(LOOK).map(([k, [value]]) => [k, value]));

  /** Drops anything unknown, and always lists settings in the same order so they can be compared. */
  function cleanLook(raw) {
    const out = {};
    for (const [k, [, allowed]] of Object.entries(LOOK)) if (raw && k in raw && allowed(raw[k])) out[k] = raw[k];
    return out;
  }

  const unsentMonths = new Map(); // row id -> month, for unsent edits to a month that isn't loaded
  const monthOfRow = (id) => data.row.get(id)?.month ?? unsentMonths.get(id);
  const splitCell = (id) => { const [row_id, column_id] = id.split(':'); return { row_id, column_id, month: monthOfRow(row_id) }; };
  const TABLES = {
    sheet: {
      name: 'sheet_info', keys: ['id'],
      idOf: (r) => r.id,
      read: (r) => ({ title: r.title }),
      write: (id, v) => ({ id, title: v.title }),
    },
    month: { name: 'sheet_months', keys: ['id'], idOf: (r) => r.id, read: () => true },
    column: {
      name: 'sheet_columns', keys: ['id'], monthly: true,
      idOf: (r) => r.id,
      read: (r) => ({
        month: r.month ?? shown, name: r.name, width: r.width, options: cleanOptions(r.options),
        position: r.position, deleted: r.deleted, format: cleanLook(r.format),
      }),
      write: (id, v) => ({ id, ...v }),
    },
    row: {
      name: 'sheet_rows', keys: ['id'], monthly: true,
      idOf: (r) => r.id,
      read: (r) => ({ month: r.month ?? shown, position: r.position, deleted: r.deleted, height: r.height ?? null }),
      write: (id, v) => ({ id, ...v }),
    },
    // Text and formatting share a table but are sent separately, so one person can
    // colour a cell while another types in it.
    cell: {
      name: 'sheet_cells', keys: ['row_id', 'column_id'], monthly: true,
      idOf: (r) => `${r.row_id}:${r.column_id}`,
      read: (r) => r.value,
      write: (id, v) => ({ ...splitCell(id), value: v }),
    },
    look: {
      name: 'sheet_cells', keys: ['row_id', 'column_id'], monthly: true,
      idOf: (r) => `${r.row_id}:${r.column_id}`,
      read: (r) => cleanLook(r.format),
      write: (id, v) => ({ ...splitCell(id), format: v }),
    },
  };
  const kindsIn = (table) => KINDS.filter((k) => TABLES[k].name === table);
  const TABLE_NAMES = [...new Set(KINDS.map((k) => TABLES[k].name))];

  const monthNow = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`; };
  let shown = monthNow();           // the month on screen
  let calendarMonth = shown;        // the month it was when we last looked
  const loadedMonths = new Set();
  const histories = new Map();      // month -> { undo, redo }
  let view = { rows: [], cols: [], rowAt: new Map(), colAt: new Map() }; // what is on screen, in order
  let user = null;
  let isEditor = false;
  let outdated = false;     // the database hasn't had the latest setup.sql yet: viewing only
  let live = false;
  let sending = false;
  let retryTimer = null;
  let retryWait = 2000;
  let loadError = '';
  let sendError = '';
  let active = null;        // { row, col } ids of the selected cell
  let head = null;          // { row, col } ids of the opposite corner, when a range is selected
  let editor = null;
  let resizing = false;
  let redrawTimer = null;

  const isLoaded = () => loadedMonths.has(shown);
  const canEdit = () => isLoaded() && isEditor && !outdated;
  const title = () => data.sheet.get('main')?.title || 'Untitled sheet';
  const cellId = (r, c) => `${view.rows[r].id}:${view.cols[c].id}`;
  const cellText = (r, c) => data.cell.get(cellId(r, c)) || '';
  const lookOf = (rowId, col) => ({ ...PLAIN, ...col.format, ...data.look.get(`${rowId}:${col.id}`) });
  const equal = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

  function cleanOptions(list) {
    return (Array.isArray(list) ? list : [])
      .filter((o) => o && String(o.label ?? '').trim())
      .map((o) => ({ label: String(o.label), color: COLORS.includes(o.color) ? o.color : 'gray' }));
  }

  /* ---------- small helpers ---------- */

  // Browser storage can be blocked; the sheet still works without it.
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or blocked */ } },
    remove(k) { try { localStorage.removeItem(k); } catch { /* blocked */ } },
  };

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children.filter((c) => c != null));
    return node;
  }

  function svg(cls, box, d) {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', box);
    s.setAttribute('aria-hidden', 'true');
    if (cls) s.setAttribute('class', cls);
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    s.append(p);
    return s;
  }
  const caret = () => svg('caret', '0 0 10 10', 'M2 3.5 5 6.5 8 3.5');
  const calendarIcon = () => svg('caret cal', '0 0 14 14', 'M2 3.5h10v8.5H2zM2 6.3h10M4.8 2v2.6M9.2 2v2.6');

  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('');
  const same = (a, b) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
  const findOption = (col, text) => col.options.find((o) => same(o.label, text));
  const nextColor = (count) => COLORS[count % COLORS.length];
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  /* ---------- dates ----------
     Dates are kept as plain text like "30 Dec 2026", which reads the same everywhere. */

  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];

  // "Due date" and "OrderDate" get a calendar; "Update" and "Candidate" don't.
  const isDateColumn = (name) => /(?<!up|out|candi|man|vali|liqui|consoli|accommo)date/i.test(name);
  const makeDate = (y, m, d) => new Date(Date.UTC(y, m, d));
  const today = () => { const n = new Date(); return makeDate(n.getFullYear(), n.getMonth(), n.getDate()); };
  const formatDate = (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)} ${d.getUTCFullYear()}`;
  const addDays = (d, n) => makeDate(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n);
  function addMonths(d, n) {
    const last = makeDate(d.getUTCFullYear(), d.getUTCMonth() + n + 1, 0);
    return makeDate(last.getUTCFullYear(), last.getUTCMonth(), Math.min(d.getUTCDate(), last.getUTCDate()));
  }

  /** Reads the usual ways of writing a date. Numbers alone are taken as day first. */
  function parseDate(text) {
    const t = text.trim().toLowerCase();
    const monthNo = (word) => MONTHS.findIndex((m) => m.toLowerCase().startsWith(word)) + 1;
    let y, m, d, x;
    if ((x = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t))) [y, m, d] = [+x[1], +x[2], +x[3]];
    else if ((x = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})$/.exec(t))) {
      [d, m, y] = [+x[1], +x[2], +x[3]];
      if (m > 12) [d, m] = [m, d];
    } else if ((x = /^(\d{1,2})(?:st|nd|rd|th)?[-\s]*([a-z]{3,9})\.?(?:[-,\s]+(\d{4}|\d{2}))?$/.exec(t))) [d, m, y] = [+x[1], monthNo(x[2]), +x[3]];
    else if ((x = /^([a-z]{3,9})\.?\s*(\d{1,2})(?:st|nd|rd|th)?(?:[,\s]+(\d{4}|\d{2}))?$/.exec(t))) [m, d, y] = [monthNo(x[1]), +x[2], +x[3]];
    else return null;
    if (!y) y = new Date().getFullYear();
    if (y < 100) y += 2000;
    const date = makeDate(y, m - 1, d);
    return m >= 1 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
  }

  const monthTitle = (id) => `${MONTHS[Number(id.slice(5)) - 1]} ${id.slice(0, 4)}`;

  let toastTimer;
  function toast(message, action) {
    const box = $('toast');
    box.replaceChildren(el('span', {}, message));
    if (action) {
      box.append(el('button', { type: 'button', onclick: () => { box.hidden = true; action.run(); } }, action.label));
    }
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, action ? 8000 : 4500);
  }

  /* ---------- changes and undo ----------
     An edit is a list of patches { kind, id, before, after }. Undo applies the
     "before" side, and skips anything a colleague has changed in the meantime. */

  const patch = (kind, id, after) => {
    const now = data[kind].get(id);
    const empty = kind === 'cell' ? '' : kind === 'look' ? {} : kind === 'sheet' ? { title: title() } : { ...after, deleted: true };
    return { kind, id, before: now ?? empty, after };
  };

  function commit(patches) {
    patches = patches.filter((p) => !equal(p.before, p.after));
    if (!patches.length) return;
    const past = history();
    past.undo.push(patches);
    if (past.undo.length > UNDO_LIMIT) past.undo.shift();
    past.redo = [];
    // What you just edited stays in view, even if it no longer matches the filter.
    for (const p of patches) if (p.kind === 'cell') kept.add(p.id.split(':')[0]);
    write(patches);
  }

  function history() {
    if (!histories.has(shown)) histories.set(shown, { undo: [], redo: [] });
    return histories.get(shown);
  }

  function write(patches) {
    for (const { kind, id, after } of patches) {
      data[kind].set(id, after);
      pending.set(`${kind} ${id}`, [kind, id]);
    }
    keep();
    if (patches.every((p) => p.kind === 'cell' || p.kind === 'look')) {
      for (const p of patches) drawCellById(p.id);
      renderBar();
      updateTools();
    } else {
      render();
    }
    send();
  }

  function timeTravel(from, to, side) {
    if (!canEdit()) return;
    closeEditor(false);
    while (from.length) {
      const patches = from.pop();
      const other = side === 'before' ? 'after' : 'before';
      const usable = patches.filter((p) => equal(data[p.kind].get(p.id), p[other]));
      if (!usable.length) continue;
      to.push(usable);
      write(usable.map((p) => ({ kind: p.kind, id: p.id, after: p[side] })));
      return;
    }
    renderBar();
  }
  const undo = () => timeTravel(history().undo, history().redo, 'before');
  const redo = () => timeTravel(history().redo, history().undo, 'after');

  /** Keeps unsent work in this browser until the server has it. */
  function keep() {
    if (pending.size) store.set('sheet-unsent-2', [...pending.values()].map(([kind, id]) => [kind, id, data[kind].get(id), monthOfRow(id.split(':')[0])]));
    else store.remove('sheet-unsent-2');
  }

  /* ---------- syncing ---------- */

  const refused = (err) => err.code === '42501' || err.status === 401 || err.status === 403;

  function check({ data: result, error, status }) {
    if (error) throw Object.assign(new Error(error.message), { code: error.code, status });
    return result;
  }

  /** Takes in one record from the server. Returns true if something visible changed. */
  function receive(kind, record) {
    const id = TABLES[kind].idOf(record);
    const key = `${kind} ${id}`;
    if ((revs.get(key) ?? -1) >= record.rev) return false;
    revs.set(key, record.rev);
    if (pending.has(key)) return false; // our newer change is about to replace it
    const value = TABLES[kind].read(record);
    // A cell that was never filled in is the same as one that is empty.
    if (equal(data[kind].get(id) ?? { cell: '', look: {} }[kind], value)) return false;
    data[kind].set(id, value);
    return true;
  }

  async function readTable(name, month) {
    const { keys, monthly } = TABLES[kindsIn(name)[0]];
    const all = [];
    for (;;) {
      let query = db.from(name).select('*');
      if (monthly && month) query = query.eq('month', month);
      for (const k of keys) query = query.order(k);
      const page = check(await query.range(all.length, all.length + PAGE - 1));
      all.push(...page);
      if (page.length < PAGE) return all;
    }
  }

  /** Reads the month on screen, starting this month's sheet first if nobody has yet. */
  async function pull() {
    const month = shown;
    const missing = (err) => ['PGRST205', '42P01', '42703'].includes(err.code);
    let records;
    try {
      try {
        records = await Promise.all(TABLE_NAMES.map((name) => readTable(name, month)));
        const now = monthNow();
        if (!records[TABLE_NAMES.indexOf('sheet_months')].some((m) => m.id === now)) {
          check(await db.rpc('sheet_open_month', { wanted: now }));
          records = await Promise.all(TABLE_NAMES.map((name) => readTable(name, month)));
        }
        outdated = false;
      } catch (err) {
        if (!missing(err)) throw err;
        // Before setup.sql is run again there are no months. The sheet can still be read.
        records = await Promise.all(TABLE_NAMES.map((name) => (name === 'sheet_months' ? [{ id: month, rev: 0 }] : readTable(name))));
        outdated = true;
      }
      let changed = false;
      TABLE_NAMES.forEach((name, i) => {
        for (const record of records[i]) for (const kind of kindsIn(name)) if (receive(kind, record)) changed = true;
      });
      const first = !loadedMonths.size;
      if (!loadedMonths.has(month)) { loadedMonths.add(month); changed = true; }
      loadError = '';
      if (first) restoreUnsent();
      // A wrong clock on this computer can ask for a month that doesn't exist.
      if (!data.month.has(shown) && data.month.size) return showMonth(monthList().at(-1));
      if (changed) scheduleRender(0); else renderBar();
    } catch (err) {
      loadError = missing(err)
        ? 'The database isn’t set up yet. Run setup.sql in Supabase.'
        : 'Can’t reach the sheet right now. Trying again…';
      renderBar();
    }
  }

  const monthList = () => [...data.month.keys()].sort();

  function showMonth(id) {
    if (id === shown) return;
    closeEditor(true);
    closePanel();
    shown = id;
    active = head = null;
    // Which columns are hidden carries over; filters are about one month's contents.
    personal.filters = {};
    personal.sort = null;
    search = $('search').value = '';
    applyView();
    pull();
  }

  /** When a new month begins while the page is open, move on to its sheet. */
  async function checkCalendar() {
    const now = monthNow();
    if (now === calendarMonth) return;
    const wasCurrent = shown === calendarMonth;
    calendarMonth = now;
    await pull();
    if (!data.month.has(now)) return;
    const occupied = editor || document.querySelector('dialog[open]');
    if (wasCurrent && !occupied) { showMonth(now); toast(`${monthTitle(now)} has started.`); }
    else { renderMonths(); toast(`${monthTitle(now)} has started.`, { label: 'Open it', run: () => showMonth(now) }); }
  }

  function restoreUnsent() {
    if (!isEditor) return;
    for (const [kind, id, value, month] of store.get('sheet-unsent-2') || []) {
      if (!data[kind] || value == null) continue;
      if (month) unsentMonths.set(id.split(':')[0], month);
      data[kind].set(id, value);
      pending.set(`${kind} ${id}`, [kind, id]);
    }
    send();
  }

  async function send() {
    if (!isEditor || outdated || sending || !pending.size) return;
    clearTimeout(retryTimer);
    sending = true;
    renderBar();
    try {
      for (const kind of WRITE_ORDER) {
        const { name, keys, write: toRecord, idOf } = TABLES[kind];
        const batch = [...pending.values()].filter(([k]) => k === kind).map(([, id]) => [id, data[kind].get(id)]);
        for (let i = 0; i < batch.length; i += WRITE_CHUNK) {
          const part = batch.slice(i, i + WRITE_CHUNK);
          const done = check(await db.from(name)
            .upsert(part.map(([id, v]) => toRecord(id, v)), { onConflict: keys.join(',') })
            .select([...keys, 'rev'].join(',')));
          const sent = new Map(part);
          for (const r of done) {
            const id = idOf(r);
            const key = `${kind} ${id}`;
            revs.set(key, Math.max(revs.get(key) ?? -1, r.rev));
            if (equal(data[kind].get(id), sent.get(id))) pending.delete(key); // unless edited again meanwhile
          }
        }
      }
      sendError = '';
      retryWait = 2000;
    } catch (err) {
      if (refused(err)) await checkAccess(); // the session may have ended, or access was taken away
      if (!isEditor) {
        sendError = 'Not saved: you no longer have edit access. Sign in again.';
        scheduleRender(0);
      } else {
        sendError = navigator.onLine === false
          ? 'You’re offline. Changes are kept here and sent when you’re back.'
          : 'Couldn’t save yet. Trying again…';
        retryTimer = setTimeout(send, retryWait);
        retryWait = Math.min(retryWait * 2, 30_000);
      }
    } finally {
      sending = false;
      keep();
      renderBar();
    }
    if (pending.size && !sendError) send();
  }

  function listen() {
    let channel = db.channel('sheet');
    for (const table of TABLE_NAMES) {
      channel = channel.on('postgres_changes', { event: '*', schema: 'public', table }, (msg) => {
        if (msg.eventType === 'DELETE') return;
        const kinds = kindsIn(table);
        // Other months are read in full when someone opens them.
        if (TABLES[kinds[0]].monthly && !loadedMonths.has(msg.new.month ?? shown)) return;
        const changed = kinds.filter((kind) => receive(kind, msg.new));
        if (!changed.length) return;
        if (table === 'sheet_months') renderMonths();
        else if (table !== 'sheet_cells' || isFiltering()) scheduleRender();
        else { drawCellById(TABLES.cell.idOf(msg.new), changed.includes('cell')); updateTools(); }
      });
    }
    channel
      // Confirms the database side is listening. Read again to cover the gap before it was.
      .on('system', {}, (msg) => { if (msg.extension === 'postgres_changes' && msg.status === 'ok') { live = true; pull(); } })
      .subscribe((status) => {
        if (status !== 'SUBSCRIBED') live = false;
        renderBar();
      });
  }

  async function checkAccess() {
    const { data: { session } } = await db.auth.getSession();
    user = session?.user || null;
    if (!user) { isEditor = false; return; }
    const { data: found, error } = await db.from('sheet_editors').select('user_id').eq('user_id', user.id).maybeSingle();
    if (!error) isEditor = Boolean(found);
  }

  async function start() {
    if (!db) {
      loadError = 'Not connected. Add your Supabase details to config.js.';
      renderBar();
      return;
    }
    await checkAccess();
    await pull();
    listen();
    db.auth.onAuthStateChange((event) => {
      if (event !== 'SIGNED_OUT' || !user) return;
      user = null;
      isEditor = false;
      render();
    });
    setInterval(async () => {
      if (document.hidden) return;
      if (user && !isEditor) {
        await checkAccess();
        if (isEditor && isLoaded()) { restoreUnsent(); render(); }
      }
      checkCalendar();
      if (!isLoaded() || !live || outdated) pull();
    }, RECHECK_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { checkCalendar(); pull(); send(); } });
    addEventListener('online', () => { pull(); send(); });
    addEventListener('offline', renderBar);
  }

  /* ---------- drawing ---------- */

  function render() {
    renderBar();
    renderMonths();
    renderGrid();
    renderFilterBar();
  }

  function renderMonths() {
    const nav = $('months');
    const list = monthList();
    nav.hidden = !list.length;
    nav.replaceChildren(...list.map((id) => el('button', {
      type: 'button', 'aria-current': id === shown ? 'true' : null, onclick: () => showMonth(id),
    }, monthTitle(id))));
    const tab = nav.querySelector('[aria-current]');
    if (tab) nav.scrollLeft = tab.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2;
  }

  /** Draws changes from others, many at once. Waits out a drag or half-composed text. */
  function scheduleRender(delay = 40) {
    if (redrawTimer != null) return;
    redrawTimer = setTimeout(() => {
      redrawTimer = null;
      if (resizing || editor?.composing) scheduleRender(300); else render();
    }, delay);
  }

  function renderBar() {
    const edit = canEdit();
    document.title = title();
    $('titleText').textContent = title();
    $('titleText').hidden = edit;
    $('titleInput').hidden = !edit;
    if (document.activeElement !== $('titleInput')) $('titleInput').value = title();
    $('tools').hidden = !isLoaded();
    $('tools').classList.toggle('viewing', !edit);
    $('undoBtn').disabled = !history().undo.length;
    $('redoBtn').disabled = !history().redo.length;
    $('signInBtn').hidden = !db || Boolean(user);
    $('signOutBtn').hidden = !user;
    $('shareBtn').hidden = !db;

    const error = loadError || (pending.size ? sendError : '');
    const s = $('status');
    s.className = error ? 'bad' : '';
    s.textContent = error || (!isLoaded() ? 'Loading…'
      : outdated && isEditor ? 'Editing is paused. Run setup.sql again in Supabase to finish the update.'
      : edit ? (pending.size ? 'Saving…' : 'All changes saved')
      : user ? 'View only. This account hasn’t been given edit access.'
      : live ? 'View only. Updates live.' : 'View only');
  }

  /** Everything in the month on screen, in order, including what is hidden or filtered out. */
  const inOrder = (map) => [...map].filter(([, v]) => !v.deleted && v.month === shown)
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));

  const allRows = () => inOrder(data.row);
  const allCols = () => inOrder(data.column);

  /* ---------- hiding, filtering and sorting ----------
     These only change what this browser shows. Nobody else's view is affected. */

  const personal = { hidden: [], filters: {}, sort: null, ...store.get('sheet-view') };
  if (personal.month !== shown) { personal.filters = {}; personal.sort = null; }
  const kept = new Set();  // rows shown regardless of the filter, because they were just edited or added
  let search = '';

  const base = (colId) => colId.split('~')[0]; // the same column has the same base in every month
  const filterFor = (col) => personal.filters[base(col.id)] || { text: '', from: '', to: '', mode: 'hide', values: [] };
  const isActiveFilter = (f) => Boolean(f.text || f.from || f.to || f.mode === 'only' || f.values.length);
  const activeFilters = () => allCols().map((col) => ({ col, f: filterFor(col) })).filter(({ f }) => isActiveFilter(f));
  const isFiltering = () => Boolean(search.trim() || personal.sort || activeFilters().length);

  function setFilter(col, f) {
    if (isActiveFilter(f)) personal.filters[base(col.id)] = f; else delete personal.filters[base(col.id)];
    applyView();
  }

  function applyView() {
    kept.clear();
    store.set('sheet-view', { ...personal, month: shown });
    render();
  }

  function clearFilters() {
    personal.filters = {};
    personal.sort = null;
    search = $('search').value = '';
    closePanel();
    applyView();
  }

  function passes(f, text) {
    const inList = f.values.includes(text);
    if (f.mode === 'only' ? !inList : inList) return false;
    if (f.text && !text.toLocaleLowerCase().includes(f.text.trim().toLocaleLowerCase())) return false;
    if (f.from || f.to) {
      const date = parseDate(text);
      if (!date || (f.from && date < parseDate(f.from)) || (f.to && date > parseDate(f.to))) return false;
    }
    return true;
  }

  function compareText(col, dir) {
    const dates = isDateColumn(col.name);
    return (a, b) => {
      if (!a || !b) return a === b ? 0 : a ? -1 : 1; // blanks stay last either way
      const [x, y] = dates ? [parseDate(a), parseDate(b)] : [null, null];
      if (dates && (x || y)) return !x ? 1 : !y ? -1 : (x - y) * dir;
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) * dir;
    };
  }

  function visibleRows(rows, cols) {
    const text = (row, col) => data.cell.get(`${row.id}:${col.id}`) || '';
    const filters = activeFilters();
    const needle = search.trim().toLocaleLowerCase();
    const result = rows.filter((row) => kept.has(row.id) || (
      filters.every(({ col, f }) => passes(f, text(row, col)))
      && (!needle || cols.some((col) => text(row, col).toLocaleLowerCase().includes(needle)))));
    const sortCol = personal.sort && cols.find((col) => base(col.id) === personal.sort.col);
    if (sortCol) {
      const compare = compareText(sortCol, personal.sort.dir);
      result.sort((a, b) => compare(text(a, sortCol), text(b, sortCol)) || a.n - b.n);
    }
    return result;
  }

  function describeFilter({ mode, values, text, from, to }) {
    const list = values.slice(0, 3).map((v) => v || 'blank').join(', ') + (values.length > 3 ? ` +${values.length - 3}` : '');
    return [
      mode === 'only' ? list || 'nothing ticked' : values.length ? `not ${list}` : '',
      text && `contains “${text.trim()}”`,
      from && `from ${formatDate(parseDate(from))}`, to && `to ${formatDate(parseDate(to))}`,
    ].filter(Boolean).join(', ');
  }

  function renderFilterBar() {
    const bar = $('filterBar');
    const cols = allCols();
    const hidden = cols.filter((col) => personal.hidden.includes(base(col.id))).length;
    $('columnsBtn').disabled = $('filterBtn').disabled = !cols.length;
    $('columnsBtn').textContent = hidden ? `Columns (${hidden} hidden)` : 'Columns';
    bar.hidden = !isLoaded() || !cols.length || !isFiltering();
    if (bar.hidden) return;
    const tag = (label, remove) => el('span', { class: 'tag' }, el('span', {}, label),
      el('button', { type: 'button', 'aria-label': `Remove: ${label}`, onclick: remove }, svg('', '0 0 14 14', 'M3.5 3.5l7 7M10.5 3.5l-7 7')));
    const sortCol = personal.sort && cols.find((col) => base(col.id) === personal.sort.col);
    bar.replaceChildren(
      el('strong', {}, `Showing ${view.rows.length} of ${allRows().length} rows`),
      ...(search.trim() ? [tag(`Search: ${search.trim()}`, () => { search = $('search').value = ''; applyView(); })] : []),
      ...activeFilters().map(({ col, f }) => tag(`${col.name}: ${describeFilter(f)}`, () => { closePanel(); setFilter(col, { text: '', from: '', to: '', mode: 'hide', values: [] }); })),
      ...(sortCol ? [tag(`Sorted by ${sortCol.name}, ${sortLabel(sortCol, personal.sort.dir)}`, () => { personal.sort = null; applyView(); })] : []),
      el('button', { type: 'button', class: 'btn quiet', onclick: clearFilters }, 'Clear all'));
  }

  const sortLabel = (col, dir) => (isDateColumn(col.name) ? ['newest first', 'oldest first'] : ['Z to A', 'A to Z'])[dir > 0 ? 1 : 0];

  function renderGrid() {
    closeMenu();
    const old = view;
    const typing = editor && { row: old.rows[editor.r].id, focused: document.activeElement === editor.input,
      from: editor.input.selectionStart, to: editor.input.selectionEnd };
    const every = allCols();
    const rows = visibleRows(allRows().map((row, i) => ({ ...row, n: i + 1 })), every);
    const cols = every.filter((col) => !personal.hidden.includes(base(col.id)));
    view = {
      rows, cols,
      rowAt: new Map(rows.map((r, i) => [r.id, i])),
      colAt: new Map(cols.map((c, i) => [c.id, i])),
    };

    const edit = canEdit();
    $('scroller').hidden = !isLoaded() || !cols.length;
    $('empty').hidden = !isLoaded() || cols.length > 0;
    $('emptyTitle').textContent = every.length ? 'All columns are hidden' : edit ? 'Start with a column' : 'Nothing here yet';
    $('emptyText').textContent = every.length ? 'Only you have them hidden. Other people still see them.'
      : edit ? 'Name it, then list the options people can pick. Cells also accept anything you type.'
      : 'Columns will appear here as soon as someone adds them.';
    $('emptyBtn').hidden = !every.length && !edit;
    $('emptyBtn').textContent = every.length ? 'Show all columns' : 'Add a column';
    $('addRowsBtn').hidden = !edit;

    const grid = $('grid');
    const hadFocus = grid.contains(document.activeElement);
    if (active) {
      // Follow the selected cell if it moved; if it is gone, select what took its place.
      const r = view.rowAt.get(active.row) ?? Math.min(old.rowAt.get(active.row) ?? 0, rows.length - 1);
      const c = view.colAt.get(active.col) ?? Math.min(old.colAt.get(active.col) ?? 0, cols.length - 1);
      active = rows[r] && cols[c] ? { row: rows[r].id, col: cols[c].id } : null;
    }
    if (head && !(view.rowAt.has(head.row) && view.colAt.has(head.col))) head = null;
    if (!cols.length) { closeEditor(false); grid.replaceChildren(); return; }
    grid.className = edit ? 'editable' : '';

    const top = el('tr', {}, el('th', { class: 'gutter', 'aria-label': 'Row number' }));
    cols.forEach((col, c) => {
      const sorted = personal.sort?.col === base(col.id) && personal.sort.dir;
      top.append(el('th', { scope: 'col', 'data-c': c, 'aria-sort': sorted ? (sorted > 0 ? 'ascending' : 'descending') : null },
        el('button', { class: 'col-btn', type: 'button', 'aria-haspopup': 'menu' },
          el('span', { title: col.name }, col.name),
          isActiveFilter(filterFor(col)) ? svg('mark', '0 0 14 14', 'M2 3h10L8.2 7.6V11L5.8 12V7.6z') : null,
          sorted ? svg('mark', '0 0 14 14', sorted > 0 ? 'M7 12V2.5M3.5 6 7 2.5 10.5 6' : 'M7 2v9.5M3.5 8 7 11.5 10.5 8') : null,
          caret()),
        edit ? el('div', { class: 'grip' }) : null));
    });
    top.append(el('th', { class: 'tail' }, edit
      ? el('button', { class: 'btn quiet', type: 'button', onclick: () => openColumnDialog(null) }, 'Add column')
      : null));

    const body = el('tbody');
    rows.forEach((row, r) => {
      const n = String(row.n);
      const tr = el('tr', {}, el('th', { class: 'gutter', scope: 'row', 'data-r': r }, ...(edit
        ? [el('button', { type: 'button', 'aria-label': `Row ${n} actions`, 'aria-haspopup': 'menu', tabindex: -1 }, n), el('div', { class: 'row-grip' })]
        : [n])));
      if (row.height) tr.style.setProperty('--row', `${row.height}px`);
      cols.forEach((_, c) => tr.append(el('td', { class: 'cell', role: 'gridcell', tabindex: -1, 'data-r': r, 'data-c': c })));
      tr.append(el('td', { class: 'tail' }));
      body.append(tr);
    });

    grid.replaceChildren(
      el('colgroup', {}, el('col'), ...cols.map(() => el('col')), el('col')),
      el('thead', {}, top), body);
    sizeColumns();
    for (let r = 0; r < rows.length; r++) for (let c = 0; c < cols.length; c++) drawCell(r, c);
    markActive(hadFocus && !typing);
    if (!active) cellAt(0, 0)?.setAttribute('tabindex', 0);
    if (typing) carryEditorOver(typing);
  }

  /** Someone else changed the layout while a cell was being typed in: keep typing in its new place. */
  function carryEditorOver({ row, focused, from, to }) {
    const r = view.rowAt.get(row);
    const c = view.colAt.get(editor.col.id);
    if (r == null || c == null || !canEdit()) return closeEditor(false);
    Object.assign(editor, { r, c, col: view.cols[c], td: cellAt(r, c) });
    editor.td.append(editor.input);
    if (focused) { editor.input.focus({ preventScroll: true }); editor.input.setSelectionRange(from, to); }
    drawPicker();
  }

  function sizeColumns() {
    const gutter = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--gutter'), 10);
    const widths = [gutter, ...view.cols.map((c) => c.width), canEdit() ? 130 : 24];
    $('grid').querySelectorAll('col').forEach((col, i) => { col.style.width = `${widths[i]}px`; });
    $('grid').style.width = `${widths.reduce((a, b) => a + b, 0)}px`;
  }

  const cellAt = (r, c) => $('grid').tBodies[0]?.rows[r]?.cells[c + 1] || null;
  const chip = (option) => el('span', { class: `chip c-${option.color}` }, option.label);

  function drawCell(r, c) {
    const td = cellAt(r, c);
    if (!td || editor?.td === td) return; // a cell being typed in is redrawn when it closes
    const col = view.cols[c];
    const value = cellText(r, c);
    const option = value && findOption(col, value);
    const isDate = isDateColumn(col.name);
    const look = lookOf(view.rows[r].id, col);
    td.classList.toggle('has-list', isDate || col.options.length > 0);
    td.classList.toggle('wrap', look.wrap);
    td.classList.toggle('centered', look.h === 'center');
    const val = el('span', { class: 'val', title: value || null }, option ? chip(option) : value);
    (option ? val.firstChild : val).style.textDecoration = [look.u && 'underline', look.s && 'line-through'].filter(Boolean).join(' ');
    dress(td, look);
    td.style.backgroundColor = look.fill;
    td.style.verticalAlign = look.v === PLAIN.v ? '' : look.v;
    td.replaceChildren(val, ...(isDate ? [calendarIcon()] : col.options.length ? [caret()] : []));
  }

  /** Text settings shared by a cell and the box you type into. */
  function dress(node, look) {
    const s = node.style;
    s.color = look.color;
    s.fontSize = look.size === PLAIN.size ? '' : `${look.size}px`;
    s.fontWeight = look.b ? '700' : '';
    s.fontStyle = look.i ? 'italic' : '';
    s.textAlign = look.h === PLAIN.h ? '' : look.h;
  }

  function drawCellById(id, highlight) {
    const [row, col] = id.split(':');
    const r = view.rowAt.get(row);
    const c = view.colAt.get(col);
    if (r == null || c == null) return;
    drawCell(r, c);
    if (!highlight) return;
    const td = cellAt(r, c);
    td.classList.remove('fresh');
    void td.offsetWidth; // restart the highlight if it is still running
    td.classList.add('fresh');
  }

  const where = () => active && { r: view.rowAt.get(active.row), c: view.colAt.get(active.col) };

  /** The selected cells, as screen positions from corner to corner. */
  function selection() {
    const a = where();
    if (!a) return null;
    const b = head ? { r: view.rowAt.get(head.row), c: view.colAt.get(head.col) } : a;
    const s = { r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r), c1: Math.min(a.c, b.c), c2: Math.max(a.c, b.c) };
    s.many = s.r1 !== s.r2 || s.c1 !== s.c2;
    s.wholeCols = s.r1 === 0 && s.r2 === view.rows.length - 1;
    s.wholeRows = s.c1 === 0 && s.c2 === view.cols.length - 1;
    return s;
  }

  function markActive(focus) {
    const grid = $('grid');
    if (!grid.tHead) return updateTools();
    grid.querySelectorAll('.on, .sel').forEach((n) => n.classList.remove('on', 'sel'));
    grid.querySelectorAll('td[tabindex="0"]').forEach((n) => n.setAttribute('tabindex', -1));
    const at = where();
    const td = at && cellAt(at.r, at.c);
    updateTools();
    if (!td) return;
    const s = selection();
    for (let r = s.r1; r <= s.r2; r++) {
      $('grid').tBodies[0].rows[r].cells[0].classList.add('on');
      if (s.many) for (let c = s.c1; c <= s.c2; c++) cellAt(r, c).classList.add('sel');
    }
    for (let c = s.c1; c <= s.c2; c++) grid.tHead.rows[0].cells[c + 1].classList.add('on');
    td.classList.add('on');
    td.setAttribute('tabindex', 0);
    if (focus) {
      td.focus({ preventScroll: true });
      const end = head && cellAt(view.rowAt.get(head.row), view.colAt.get(head.col));
      if (!head || (!s.wholeCols && !s.wholeRows)) reveal(end || td);
    }
  }

  function select(r1, c1, r2, c2) {
    if (!view.rows.length || !view.cols.length) return;
    active = { row: view.rows[r1].id, col: view.cols[c1].id };
    extendTo(r2, c2);
  }

  /** Stretches the selection from the active cell to another one. */
  function extendTo(r, c) {
    const to = { row: view.rows[clamp(r, 0, view.rows.length - 1)].id, col: view.cols[clamp(c, 0, view.cols.length - 1)].id };
    head = to.row === active.row && to.col === active.col ? null : to;
    markActive(true);
  }

  /** Calls fn(rowId, column) for every selected cell. */
  function eachSelected(fn) {
    const s = selection();
    if (!s) return [];
    const out = [];
    for (let r = s.r1; r <= s.r2; r++) for (let c = s.c1; c <= s.c2; c++) out.push(fn(view.rows[r].id, view.cols[c]));
    return out;
  }

  /* ---------- formatting ---------- */

  /** Applies settings such as { b: true } to the selection. */
  function format(settings) {
    const s = selection();
    if (!s || !canEdit()) return;
    // A whole column keeps its formatting itself, so new rows and next month's sheet get it too.
    const wholeCols = s.wholeCols && view.rows.length === allRows().length;
    const patches = [];
    const formats = new Map();
    for (let c = s.c1; c <= s.c2; c++) {
      const { id } = view.cols[c];
      const now = data.column.get(id);
      let own = now.format;
      if (wholeCols) {
        own = { ...own, ...settings };
        for (const k of Object.keys(settings)) if (own[k] === PLAIN[k]) delete own[k];
        own = cleanLook(own);
        patches.push(patch('column', id, { ...now, format: own }));
      }
      formats.set(id, own);
    }
    eachSelected((rowId, col) => patches.push(lookPatch(rowId, col.id, settings, formats.get(col.id))));
    commit(patches);
    markActive(false);
  }

  /** A cell only stores settings that differ from its column's. */
  function lookPatch(rowId, colId, settings, columnFormat = data.column.get(colId).format) {
    const id = `${rowId}:${colId}`;
    const next = { ...data.look.get(id), ...settings };
    for (const k of Object.keys(next)) if (next[k] === (columnFormat[k] ?? PLAIN[k])) delete next[k];
    return patch('look', id, cleanLook(next));
  }

  const activeLook = () => { const at = where(); return at ? lookOf(view.rows[at.r].id, view.cols[at.c]) : null; };
  const toggleLook = (k) => { const look = activeLook(); if (look) format({ [k]: !look[k] }); };
  const setSize = (n) => { if (Number.isFinite(n)) format({ size: clamp(Math.round(n), 8, 60) }); };

  function updateTools() {
    const look = canEdit() ? activeLook() : null;
    $('tools').querySelectorAll('[data-look]').forEach((b) => {
      const [k, v] = b.dataset.look.split(':');
      b.disabled = !look;
      if (k !== 'clear') b.setAttribute('aria-pressed', String(Boolean(look && (v ? look[k] === v : look[k]))));
    });
    $('tools').querySelectorAll('[data-size], [data-color], #sizeInput').forEach((b) => { b.disabled = !look; });
    if (document.activeElement !== $('sizeInput')) $('sizeInput').value = look ? look.size : '';
    $('textBar').style.fill = look?.color || 'currentColor';
    $('fillBar').style.fill = look?.fill || 'transparent';
  }

  /** Scrolls a cell clear of the sticky header and row numbers. */
  function reveal(td) {
    const box = $('scroller');
    const seen = box.getBoundingClientRect();
    const rect = td.getBoundingClientRect();
    const top = seen.top + $('grid').tHead.offsetHeight;
    const left = seen.left + $('grid').tHead.rows[0].cells[0].offsetWidth;
    const right = seen.left + box.clientWidth;
    const bottom = seen.top + box.clientHeight;
    if (rect.top < top) box.scrollTop -= top - rect.top;
    else if (rect.bottom > bottom) box.scrollTop += rect.bottom - bottom;
    if (rect.left < left) box.scrollLeft -= left - rect.left;
    else if (rect.right > right) box.scrollLeft += Math.min(rect.right - right, rect.left - left);
  }

  function moveTo(r, c, focus = true) {
    if (!view.rows.length || !view.cols.length) return;
    active = {
      row: view.rows[clamp(r, 0, view.rows.length - 1)].id,
      col: view.cols[clamp(c, 0, view.cols.length - 1)].id,
    };
    head = null;
    markActive(focus);
  }

  function step(r, c, by) {
    const n = r * view.cols.length + c + by;
    if (n < 0 || n >= view.rows.length * view.cols.length) return moveTo(r, c);
    moveTo(Math.floor(n / view.cols.length), n % view.cols.length);
  }

  function place(box, rect, minWidth) {
    box.hidden = false;
    box.style.minWidth = minWidth ? `${minWidth}px` : '';
    const { width, height } = box.getBoundingClientRect();
    const below = rect.bottom + 2;
    const fits = below + height <= innerHeight - 8;
    box.style.top = `${fits ? below : Math.max(8, rect.top - height - 2)}px`;
    box.style.left = `${clamp(rect.left, 8, Math.max(8, innerWidth - width - 8))}px`;
  }
  const placePicker = () => place($('picker'), editor.td.getBoundingClientRect(), clamp(editor.td.offsetWidth, 200, 340));

  /* ---------- cell editor: type anything, or pick from the list ---------- */

  function openEditor(r, c, typed) {
    closeEditor(true);
    closeMenu();
    moveTo(r, c);
    const col = view.cols[c];
    const td = cellAt(r, c);
    const original = cellText(r, c);
    const input = el('input', {
      class: 'cell-input', type: 'text', role: 'combobox', autocomplete: 'off', spellcheck: 'false',
      'aria-autocomplete': 'list', 'aria-expanded': 'true', 'aria-controls': 'pickerList',
      'aria-label': `${col.name}, row ${view.rows[r].n}`,
    });
    input.value = typed ?? original;
    dress(input, lookOf(view.rows[r].id, col));
    td.append(input);
    editor = {
      r, c, col, td, input, original, filtering: typed != null, hot: -1, picks: [],
      month: parseDate(input.value) || today(), // the month the calendar shows
      day: null,                                // the day highlighted with the arrow keys
    };
    input.addEventListener('input', () => {
      Object.assign(editor, { filtering: true, hot: -1, day: null, month: parseDate(input.value) || editor.month });
      drawPicker();
    });
    input.addEventListener('keydown', onEditorKey);
    input.addEventListener('compositionstart', () => { editor.composing = true; });
    input.addEventListener('compositionend', () => { if (editor) editor.composing = false; });
    drawPicker();
    // On a touch screen the keyboard would cover the list, so it waits for a second tap.
    const listFirst = typed == null && (col.options.length > 0 || isDateColumn(col.name)) && matchMedia('(pointer: coarse)').matches;
    if (!listFirst) {
      input.focus({ preventScroll: true });
      if (typed == null) input.select();
    }
  }

  function drawPicker() {
    const { col, input, filtering, original } = editor;
    const isDate = isDateColumn(col.name);
    const text = input.value.trim();
    const needle = text.toLocaleLowerCase();
    const matches = filtering && needle
      ? col.options.filter((o) => o.label.toLocaleLowerCase().includes(needle))
      : col.options;
    const picks = matches.map((option) => ({ option, run: () => finish(option.label) }));
    if (filtering && text && !findOption(col, text) && (!isDate || col.options.length)) picks.push({ add: text, run: () => addAndPick(text) });
    editor.picks = picks;

    $('pickerList').replaceChildren(...picks.map((p, i) => {
      const chosen = Boolean(p.option && original && same(p.option.label, original));
      return el('div', {
        id: `pick-${i}`, role: 'option', class: `opt${p.add ? ' add' : ''}`, 'aria-selected': String(chosen), onclick: p.run,
      },
      p.add ? `Add “${p.add}” to the options` : chip(p.option),
      chosen ? svg('tick', '0 0 14 14', 'M2.5 7.5 5.5 10.5 11.5 3.5') : null);
    }));

    $('calendar').hidden = !isDate;
    if (isDate) drawCalendar();

    const footButton = (label, run) => el('button', { type: 'button', class: 'btn quiet', tabindex: -1, onclick: run }, label);
    $('pickerFoot').replaceChildren(
      ...(isDate ? [footButton('Today', () => finish(formatDate(today())))] : []),
      ...(isDate && !col.options.length ? [] : [footButton(col.options.length ? 'Edit options' : 'Add options',
        () => { closeEditor(true); openColumnDialog(col.id); })]),
      ...(original ? [footButton('Clear cell', () => finish(''))] : []));
    placePicker();
    markHot();
  }

  function drawCalendar() {
    const { month, day, input } = editor;
    const chosen = parseDate(input.value);
    const is = (a, b) => Boolean(a && b) && a.getTime() === b.getTime();
    const turn = (label, path, by) => el('button', {
      type: 'button', tabindex: -1, 'aria-label': label, title: label,
      onclick: () => { editor.month = addMonths(editor.month, by); editor.day = null; drawPicker(); },
    }, svg('', '0 0 14 14', path));
    const first = makeDate(month.getUTCFullYear(), month.getUTCMonth(), 1);
    const start = addDays(first, -first.getUTCDay());
    // Always six weeks, so the calendar doesn't change height between months.
    const days = Array.from({ length: 42 }, (_, i) => {
      const date = addDays(start, i);
      const cls = [date.getUTCMonth() !== first.getUTCMonth() && 'other', is(date, today()) && 'today',
        is(date, chosen) && 'chosen', is(date, day) && 'hot'].filter(Boolean).join(' ');
      return el('button', {
        type: 'button', tabindex: -1, class: cls || null, id: is(date, day) ? 'hot-day' : null,
        'aria-label': formatDate(date), 'aria-pressed': String(is(date, chosen)), onclick: () => finish(formatDate(date)),
      }, String(date.getUTCDate()));
    });
    $('calendar').replaceChildren(
      el('div', { class: 'cal-head' },
        turn('Previous year', 'M7 3 3 7l4 4M11 3 7 7l4 4', -12), turn('Previous month', 'M9 3 5 7l4 4', -1),
        el('strong', { 'aria-live': 'polite' }, `${MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}`),
        turn('Next month', 'M5 3l4 4-4 4', 1), turn('Next year', 'M3 3l4 4-4 4M7 3l4 4-4 4', 12)),
      el('div', { class: 'cal-days' },
        ...['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d) => el('span', { 'aria-hidden': 'true' }, d)), ...days));
  }

  /** Arrow keys in a date cell: Down steps into the calendar, then all four move around it. */
  function onCalendarKey(key) {
    const { day, input } = editor;
    let next;
    if (!day) {
      if (key !== 'ArrowDown' && key !== 'ArrowUp') return false;
      next = parseDate(input.value) || today();
    } else {
      const days = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[key];
      const months = { PageUp: -1, PageDown: 1 }[key];
      if (!days && !months) return false;
      next = days ? addDays(day, days) : addMonths(day, months);
    }
    editor.day = editor.month = next;
    drawPicker();
    return true;
  }

  function markHot() {
    if (editor.day) { editor.input.setAttribute('aria-activedescendant', 'hot-day'); return; }
    const items = [...$('pickerList').children];
    items.forEach((n, i) => n.classList.toggle('hot', i === editor.hot));
    const hot = items[editor.hot];
    if (hot) { hot.scrollIntoView({ block: 'nearest' }); editor.input.setAttribute('aria-activedescendant', hot.id); }
    else editor.input.removeAttribute('aria-activedescendant');
  }

  function onEditorKey(e) {
    e.stopPropagation();
    if (e.isComposing) return;
    const { r, c, col, picks, hot, day, filtering } = editor;
    const inCalendar = isDateColumn(col.name) && !(filtering && picks.some((p) => p.option));
    if (inCalendar && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && onCalendarKey(e.key)) return e.preventDefault();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!picks.length) return;
      const by = e.key === 'ArrowDown' ? 1 : -1;
      editor.hot = hot < 0 ? (by > 0 ? 0 : picks.length - 1) : (hot + by + picks.length) % picks.length;
      markHot();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      if (day) finish(formatDate(day)); else if (picks[hot]) picks[hot].run(); else closeEditor(true);
      if (e.key === 'Enter') moveTo(r + (e.shiftKey ? -1 : 1), c);
      else step(r, c, e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeEditor(false);
      markActive(true);
    }
  }

  /** The patch for putting text in a cell. Typing an option's name picks that option. */
  function cellPatch(rowId, col, text) {
    const value = text.trim();
    const option = value && findOption(col, value);
    return patch('cell', `${rowId}:${col.id}`, option ? option.label : value);
  }

  function closeEditor(keepText) {
    if (!editor) return;
    const { r, c, col, input, original } = editor;
    const refocus = document.activeElement === input;
    editor = null;
    $('picker').hidden = true;
    input.remove();
    if (keepText && canEdit() && input.value.trim() !== original) commit([cellPatch(view.rows[r].id, col, input.value)]);
    drawCell(r, c);
    if (refocus) markActive(true);
  }

  function finish(value) {
    editor.input.value = value;
    closeEditor(true);
    markActive(true);
  }

  function addAndPick(label) {
    const { r, col } = editor;
    const row = view.rows[r].id;
    closeEditor(false);
    const now = data.column.get(col.id);
    commit([
      patch('column', col.id, { ...now, options: [...now.options, { label, color: nextColor(now.options.length) }] }),
      patch('cell', `${row}:${col.id}`, label),
    ]);
    markActive(true);
  }

  /* ---------- rows and columns ---------- */

  /** Patches that make room at `index` in an ordered list, plus the free positions. */
  function openSlots(kind, list, index, count) {
    const lo = index > 0 ? list[index - 1].position : (list[0]?.position ?? 0) - count - 1;
    const hi = index < list.length ? list[index].position : lo + count + 1;
    const gap = (hi - lo) / (count + 1);
    const slots = Array.from({ length: count }, (_, i) => lo + gap * (i + 1));
    if (gap > 1e-6) return { slots, patches: [] };
    // Too tight after very many inserts in one spot: number everything afresh.
    return {
      slots: slots.map((_, i) => index + i),
      patches: list.map((item, i) => patch(kind, item.id, { ...data[kind].get(item.id), position: i < index ? i : i + count })),
    };
  }

  /** `index` counts all rows of the month, including any that are filtered out. */
  function insertRows(index, count, extra = {}) {
    const { slots, patches } = openSlots('row', allRows(), index, count);
    const added = slots.map((position) => patch('row', newId(), { month: shown, position, deleted: false, height: null, ...extra }));
    for (const p of added) kept.add(p.id);
    return [...patches, ...added];
  }

  /** Moves a column past its visible neighbour. */
  function moveColumn(c, by) {
    const { id } = view.cols[c];
    const others = allCols().filter((col) => col.id !== id);
    const to = others.findIndex((col) => col.id === view.cols[c + by].id) + (by > 0 ? 1 : 0);
    const { slots, patches } = openSlots('column', others, to, 1);
    commit([...patches, patch('column', id, { ...data.column.get(id), position: slots[0] })]);
  }

  function openMenu(anchor, items) {
    closeEditor(true);
    const menu = $('menu');
    menu.replaceChildren(...items.filter(Boolean).map((it) => it === '-'
      ? el('hr')
      : el('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : null, onclick: () => { closeMenu(); it.run(); } }, it.label)));
    place(menu, anchor.getBoundingClientRect());
    menu.anchor = anchor;
    menu.anchorTop = anchor.getBoundingClientRect().top;
    menu.anchorLeft = anchor.getBoundingClientRect().left;
    menu.querySelector('button').focus();
  }

  function closeMenu(refocus) {
    const menu = $('menu');
    if (menu.hidden) return;
    menu.hidden = true;
    if (!refocus) return;
    if (active && menu.anchor.closest('#grid')) $('grid').querySelector('td.on')?.focus({ preventScroll: true });
    else menu.anchor.focus();
  }

  const plural = (n, word) => (n === 1 ? word : `${n} ${word}s`);

  function columnMenu(anchor, c) {
    const col = view.cols[c];
    const every = allCols();
    const index = every.findIndex((x) => x.id === col.id);
    const s = selection();
    const chosen = s && s.wholeCols && c >= s.c1 && c <= s.c2 ? view.cols.slice(s.c1, s.c2 + 1) : [col];
    const many = plural(chosen.length, 'column');
    const sortBy = (dir) => ({ label: `Sort ${sortLabel(col, dir)}`, run: () => { personal.sort = { col: base(col.id), dir }; applyView(); } });
    openMenu(anchor, [
      { label: 'Filter…', run: () => openFilter(anchor.getBoundingClientRect(), col) },
      sortBy(1), sortBy(-1),
      { label: `Hide ${many}`, run: () => hideColumns(chosen) },
      ...(!canEdit() ? [] : [
        '-',
        { label: 'Edit name and options', run: () => openColumnDialog(col.id) },
        { label: `Resize ${many}`, run: () => openSizeDialog('column', chosen) },
        { label: 'Insert column left', run: () => openColumnDialog(null, index) },
        { label: 'Insert column right', run: () => openColumnDialog(null, index + 1) },
        c > 0 && { label: 'Move left', run: () => moveColumn(c, -1) },
        c < view.cols.length - 1 && { label: 'Move right', run: () => moveColumn(c, 1) },
        '-',
        { label: `Delete ${many}`, danger: true, run: () => {
          commit(chosen.map(({ id }) => patch('column', id, { ...data.column.get(id), deleted: true })));
          toast(chosen.length > 1 ? `Deleted ${many}.` : `Deleted “${col.name}”.`, { label: 'Undo', run: undo });
        } },
      ]),
    ]);
  }

  function rowMenu(anchor, r) {
    const { id, n } = view.rows[r];
    const index = allRows().findIndex((x) => x.id === id);
    const s = selection();
    const chosen = s && s.wholeRows && r >= s.r1 && r <= s.r2 ? view.rows.slice(s.r1, s.r2 + 1) : [view.rows[r]];
    const many = plural(chosen.length, 'row');
    openMenu(anchor, [
      { label: 'Insert row above', run: () => commit(insertRows(index, 1)) },
      { label: 'Insert row below', run: () => commit(insertRows(index + 1, 1)) },
      { label: `Resize ${many}`, run: () => openSizeDialog('row', chosen) },
      '-',
      { label: `Delete ${many}`, danger: true, run: () => {
        commit(chosen.map((row) => patch('row', row.id, { ...data.row.get(row.id), deleted: true })));
        toast(chosen.length > 1 ? `Deleted ${many}.` : `Deleted row ${n}.`, { label: 'Undo', run: undo });
      } },
    ]);
  }

  /* ---------- panels: columns, filters, colours ---------- */

  let panelOpener = null;

  function openPanel(anchor, opener, ...content) {
    closeEditor(true);
    closeMenu();
    const panel = $('panel');
    panel.replaceChildren(...content.filter(Boolean));
    place(panel, anchor);
    panelOpener = opener;
    // On a touch screen, focusing a field would bring up the keyboard over the panel.
    if (!matchMedia('(pointer: coarse)').matches) panel.querySelector('input:not([type="color"]), button')?.focus();
  }

  function closePanel(refocus) {
    if ($('panel').hidden) return;
    $('panel').hidden = true;
    if (refocus && panelOpener?.isConnected) panelOpener.focus();
    panelOpener = null;
  }

  const checkRow = (label, checked, onchange, note) => {
    const box = el('input', { type: 'checkbox', checked, onchange: () => onchange(box.checked) });
    return el('label', { class: 'check' }, box, label, note == null ? null : el('small', {}, String(note)));
  };

  function hideColumns(cols) {
    personal.hidden = [...new Set([...personal.hidden, ...cols.map((col) => base(col.id))])];
    applyView();
    toast(cols.length > 1 ? `${cols.length} columns hidden for you.` : `“${cols[0].name}” is hidden for you.`, {
      label: 'Undo', run: () => { personal.hidden = personal.hidden.filter((id) => !cols.some((col) => base(col.id) === id)); applyView(); },
    });
  }

  function showAllColumns() {
    personal.hidden = [];
    applyView();
  }

  function openColumns(opener) {
    const rows = allCols().map((col) => checkRow(col.name, !personal.hidden.includes(base(col.id)), (on) => {
      personal.hidden = on ? personal.hidden.filter((id) => id !== base(col.id)) : [...personal.hidden, base(col.id)];
      applyView();
    }));
    openPanel(opener.getBoundingClientRect(), opener,
      el('h2', {}, 'Columns to show'),
      el('p', { class: 'hint' }, 'This only changes your own view.'),
      el('div', { class: 'checks' }, ...rows),
      el('div', { class: 'panel-foot' }, el('button', { type: 'button', class: 'btn quiet', onclick: () => { showAllColumns(); closePanel(true); } }, 'Show all')));
  }

  function openFilter(anchor, col, opener = null) {
    const id = col.id;
    const counts = new Map();
    for (const row of allRows()) {
      const text = data.cell.get(`${row.id}:${id}`) || '';
      counts.set(text, (counts.get(text) || 0) + 1);
    }
    const order = new Map(col.options.map((o, i) => [o.label, i]));
    const compare = compareText(col, 1);
    const values = [...counts.keys()].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || compare(a, b));
    for (const v of filterFor(col).values) if (!counts.has(v)) values.push(v);

    const now = () => filterFor(col);
    const update = (part) => setFilter(col, { ...now(), ...part });
    const ticked = (v) => (now().mode === 'only') === now().values.includes(v);
    const list = el('div', { class: 'checks', role: 'group', 'aria-label': 'Values' });
    const drawList = () => list.replaceChildren(...values.slice(0, MAX_VALUES).map((v) => {
      const option = v && findOption(col, v);
      return checkRow(option ? chip(option) : el('span', { class: v ? null : 'faint' }, v || 'Blank'), ticked(v), (on) => {
        const { mode, values: chosen } = now();
        const add = (mode === 'only') === on;
        update({ values: add ? [...chosen, v] : chosen.filter((x) => x !== v) });
      }, counts.get(v) || 0);
    }));
    drawList();
    const bulk = (label, mode) => el('button', { type: 'button', class: 'btn quiet', onclick: () => { update({ mode, values: [] }); drawList(); } }, label);

    const field = (label, type, key) => {
      const input = el('input', { type, oninput: () => update({ [key]: input.value }) });
      input.value = now()[key];
      return el('label', { class: 'field' }, el('span', {}, label), input);
    };
    openPanel(anchor, opener,
      el('h2', {}, `Filter “${col.name}”`),
      isDateColumn(col.name)
        ? el('div', { class: 'pair' }, field('From', 'date', 'from'), field('To', 'date', 'to'))
        : field('Contains', 'text', 'text'),
      el('div', { class: 'bulk' }, bulk('Tick all', 'hide'), bulk('Untick all', 'only')),
      list,
      values.length > MAX_VALUES ? el('p', { class: 'hint' }, `Listing the first ${MAX_VALUES} values.`) : null,
      el('div', { class: 'panel-foot' },
        el('button', { type: 'button', class: 'btn quiet', onclick: () => { closePanel(true); setFilter(col, { text: '', from: '', to: '', mode: 'hide', values: [] }); } }, 'Clear filter'),
        el('button', { type: 'button', class: 'btn', onclick: () => closePanel(true) }, 'Done')));
  }

  const SWATCHES = {
    color: [['Grey', '#5b6862'], ['Red', '#b3261e'], ['Orange', '#b4540a'], ['Olive', '#7a6400'], ['Green', '#12694a'],
      ['Teal', '#0b6b72'], ['Blue', '#1f5fa8'], ['Purple', '#6a3fb5'], ['Pink', '#a8327a'], ['White', '#ffffff']],
    fill: [['Light grey', '#eceff0'], ['Light red', '#fbdcd7'], ['Light orange', '#fde3c8'], ['Light yellow', '#fdf0b8'], ['Light green', '#d6efdf'],
      ['Light teal', '#d0eef0'], ['Light blue', '#d8e8fb'], ['Light purple', '#e8dff8'], ['Light pink', '#f9dcec'], ['Grey', '#b9c2be'],
      ['Red', '#ef9a8e'], ['Orange', '#f7bd80'], ['Yellow', '#f6d95e'], ['Green', '#8fd3a8'], ['Teal', '#7fcfd4'],
      ['Blue', '#93bff0'], ['Purple', '#bfa6ec'], ['Pink', '#eda3cb'], ['Dark green', '#12694a'], ['Black', '#1b2420']],
  };

  function openColors(opener) {
    const kind = opener.dataset.color;
    const now = activeLook()?.[kind] || '';
    const pick = (value) => { closePanel(); format({ [kind]: value }); markActive(true); };
    const custom = el('input', { type: 'color', onchange: () => pick(custom.value) });
    custom.value = now || (kind === 'fill' ? '#ffffff' : '#1b2420');
    openPanel(opener.getBoundingClientRect(), opener,
      el('button', { type: 'button', class: 'btn quiet reset', onclick: () => pick('') }, kind === 'fill' ? 'No fill' : 'Default colour'),
      el('div', { class: 'swatches' }, ...SWATCHES[kind].map(([name, hex]) => {
        const b = el('button', { type: 'button', title: name, 'aria-label': name, 'aria-pressed': String(hex === now), onclick: () => pick(hex) });
        b.style.backgroundColor = hex;
        return b;
      })),
      el('label', { class: 'custom' }, custom, 'Other colour'));
  }

  /* ---------- size dialog ---------- */

  let sizeTarget = null; // { kind, items }

  function openSizeDialog(kind, items) {
    sizeTarget = { kind, items };
    const isRow = kind === 'row';
    $('sizeHeading').textContent = isRow ? 'Row height' : 'Column width';
    $('sizeValue').min = isRow ? MIN_HEIGHT : MIN_WIDTH;
    $('sizeValue').max = isRow ? MAX_HEIGHT : MAX_WIDTH;
    $('sizeValue').value = isRow ? (items[0].height ?? '') : items[0].width;
    $('sizeDialog').showModal();
    $('sizeValue').select();
  }

  function resize(kind, items, size) {
    commit(items.map(({ id }) => patch(kind, id, kind === 'row'
      ? { ...data.row.get(id), height: size && clamp(Math.round(size), MIN_HEIGHT, MAX_HEIGHT) }
      : { ...data.column.get(id), width: clamp(Math.round(size || 180), MIN_WIDTH, MAX_WIDTH) })));
  }

  /* ---------- column dialog ---------- */

  let dialogTarget = null; // { id } to edit, or { id: null, index } to add

  function optionRow({ label = '', color, original = null }) {
    const input = el('input', { type: 'text', maxlength: 200, 'aria-label': 'Option' });
    input.value = label;
    const swatch = el('button', { type: 'button', title: 'Change colour' });
    const row = el('div', { class: 'option-row' }, swatch, input,
      el('button', { type: 'button', class: 'drop', 'aria-label': 'Remove option', title: 'Remove option', onclick: () => row.remove() },
        svg('', '0 0 14 14', 'M3 3l8 8M11 3l-8 8')));
    row.info = { color, original };
    const paint = () => {
      swatch.className = `swatch c-${row.info.color}`;
      swatch.setAttribute('aria-label', `Colour: ${row.info.color}. Change`);
    };
    paint();
    swatch.addEventListener('click', () => {
      row.info.color = nextColor(COLORS.indexOf(row.info.color) + 1);
      paint();
    });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (input.value.trim()) addOptionRow(row);
      } else if (e.key === 'Backspace' && !input.value && row.previousElementSibling) {
        e.preventDefault();
        row.previousElementSibling.querySelector('input').focus();
        row.remove();
      }
    });
    input.addEventListener('paste', (e) => {
      const lines = e.clipboardData.getData('text').split(/[\r\n\t]+/).map((s) => s.trim()).filter(Boolean);
      if (lines.length < 2) return;
      e.preventDefault();
      if (!input.value.trim()) input.value = lines.shift();
      let at = row;
      for (const line of lines) at = addOptionRow(at, line);
    });
    return row;
  }

  function addOptionRow(after, label = '') {
    const box = $('optionRows');
    const row = optionRow({ label, color: nextColor(box.children.length) });
    if (after) after.after(row); else box.append(row);
    row.querySelector('input').focus();
    return row;
  }

  /** `index` counts all columns of the month, including hidden ones. */
  function openColumnDialog(id, index = allCols().length) {
    const col = id && data.column.get(id);
    dialogTarget = { id, index };
    $('columnHeading').textContent = col ? 'Edit column' : 'Add a column';
    $('columnSubmit').textContent = col ? 'Apply' : 'Add column';
    $('columnName').value = col ? col.name : '';
    const rows = col ? col.options.map((o) => optionRow({ ...o, original: o.label })) : [];
    if (!rows.length) rows.push(optionRow({ color: COLORS[0] }));
    $('optionRows').replaceChildren(...rows);
    $('dateHint').hidden = !isDateColumn($('columnName').value);
    $('columnDialog').showModal();
    $('columnName').focus();
    $('columnName').select();
  }

  function applyColumnDialog() {
    const { id, index } = dialogTarget;
    const options = [];
    const renamed = new Map();
    for (const row of $('optionRows').children) {
      const label = row.querySelector('input').value.trim();
      if (!label) continue;
      const { color, original } = row.info;
      const twin = options.find((o) => same(o.label, label));
      if (!twin) options.push({ label, color });
      if (original) renamed.set(original, twin ? twin.label : label);
    }
    const name = $('columnName').value.trim();

    if (id) {
      const now = data.column.get(id);
      const patches = [patch('column', id, { ...now, name: name || now.name, options })];
      // Cells follow a renamed option. A removed option stays behind as plain text.
      for (const [cell, text] of data.cell) {
        if (cell.endsWith(`:${id}`) && renamed.has(text)) patches.push(patch('cell', cell, renamed.get(text)));
      }
      commit(patches);
      return;
    }
    const every = allCols();
    const { slots, patches } = openSlots('column', every, clamp(index, 0, every.length), 1);
    const colId = newId();
    commit([
      ...patches,
      patch('column', colId, {
        month: shown, name: name || `Column ${every.length + 1}`, width: 180, options, position: slots[0], deleted: false, format: {},
      }),
      ...(allRows().length ? [] : insertRows(0, NEW_SHEET_ROWS)),
    ]);
    moveTo(0, view.colAt.get(colId));
  }

  /* ---------- sign in ---------- */

  async function signIn() {
    const fail = (msg) => { $('signInError').textContent = msg; $('signInError').hidden = false; };
    const email = $('emailInput').value.trim();
    const password = $('passwordInput').value;
    if (!email || !password) return fail('Enter your email and password.');
    $('signInSubmit').disabled = true;
    try {
      const { error } = await db.auth.signInWithPassword({ email, password });
      if (error) {
        return fail(error.code === 'invalid_credentials' ? 'That email and password don’t match.'
          : error.code === 'email_not_confirmed' ? 'This email hasn’t been confirmed yet. Confirm it in Supabase first.'
          : error.status === 429 ? 'Too many attempts. Wait a minute and try again.'
          : 'Couldn’t sign in. Check your connection and try again.');
      }
      await checkAccess();
      $('signInDialog').close();
      sendError = '';
      if (isLoaded()) restoreUnsent(); else await pull();
      render();
    } finally {
      $('signInSubmit').disabled = false;
    }
  }

  async function signOut() {
    closeEditor(true);
    if (pending.size && !confirm('Some changes haven’t been saved yet. Sign out and lose them?')) return;
    pending.clear();
    keep();
    await db.auth.signOut({ scope: 'local' });
    location.reload();
  }

  /* ---------- events ---------- */

  // Press and drag to select several cells. A plain click opens the cell.
  let dragFrom = null;
  let dragged = false;

  $('grid').addEventListener('mousedown', (e) => {
    const td = e.target.closest('td.cell');
    if (!td || e.button !== 0 || e.target.matches('.cell-input')) return;
    e.preventDefault();
    const r = Number(td.dataset.r);
    const c = Number(td.dataset.c);
    dragged = e.shiftKey;
    if (e.shiftKey && active) extendTo(r, c); else moveTo(r, c);
    dragFrom = { r, c };
  });
  $('grid').addEventListener('mouseover', (e) => {
    const td = dragFrom && e.buttons === 1 && e.target.closest('td.cell');
    if (!td) return;
    const r = Number(td.dataset.r);
    const c = Number(td.dataset.c);
    if (!dragged && r === dragFrom.r && c === dragFrom.c) return;
    dragged = true;
    extendTo(r, c);
  });
  document.addEventListener('mouseup', () => { dragFrom = null; });

  $('grid').addEventListener('click', (e) => {
    const td = e.target.closest('td.cell');
    if (td) {
      if (dragged) { dragged = false; return; }
      const r = Number(td.dataset.r);
      const c = Number(td.dataset.c);
      if (!canEdit()) moveTo(r, c);
      else if (editor?.td !== td) openEditor(r, c);
      return;
    }
    const colBtn = e.target.closest('.col-btn');
    const rowBtn = e.target.closest('.gutter button');
    if (!colBtn && !rowBtn) return;
    const s = selection();
    const last = { r: view.rows.length - 1, c: view.cols.length - 1 };
    if (colBtn) {
      const c = Number(colBtn.parentElement.dataset.c);
      if (e.shiftKey && active) return select(0, where().c, last.r, c);
      if (!(s?.wholeCols && c >= s.c1 && c <= s.c2)) select(0, c, last.r, c);
      columnMenu(colBtn, c);
    } else {
      const r = Number(rowBtn.parentElement.dataset.r);
      if (e.shiftKey && active) return select(where().r, 0, r, last.c);
      if (!(s?.wholeRows && r >= s.r1 && r <= s.r2)) select(r, 0, r, last.c);
      rowMenu(rowBtn, r);
    }
  });

  $('grid').addEventListener('focusin', (e) => {
    if (e.target.matches('td.cell') && !e.target.classList.contains('on')) {
      moveTo(Number(e.target.dataset.r), Number(e.target.dataset.c), false);
    }
  });

  $('grid').addEventListener('keydown', (e) => {
    if (!e.target.matches('td.cell') || !active) return;
    const { r, c } = where();
    const mod = e.ctrlKey || e.metaKey;
    const page = Math.max(1, Math.floor($('scroller').clientHeight / e.target.offsetHeight) - 2);
    // With Shift held, the far corner of the selection moves and the active cell stays.
    const from = e.shiftKey && head ? { r: view.rowAt.get(head.row), c: view.colAt.get(head.col) } : { r, c };
    const go = {
      ArrowUp: [mod ? 0 : from.r - 1, from.c], ArrowDown: [mod ? Infinity : from.r + 1, from.c],
      ArrowLeft: [from.r, mod ? 0 : from.c - 1], ArrowRight: [from.r, mod ? Infinity : from.c + 1],
      Home: [mod ? 0 : from.r, 0], End: [mod ? Infinity : from.r, Infinity],
      PageUp: [from.r - page, from.c], PageDown: [from.r + page, from.c],
    }[e.key];
    if (go) { e.preventDefault(); return e.shiftKey ? extendTo(...go) : moveTo(...go); }
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); return select(0, 0, view.rows.length - 1, view.cols.length - 1); }
    if (e.key === 'Escape' && head) return moveTo(r, c);
    if (e.key === 'Tab') {
      const n = r * view.cols.length + c + (e.shiftKey ? -1 : 1);
      if (n < 0 || n >= view.rows.length * view.cols.length) return; // let focus leave the grid
      e.preventDefault();
      return step(r, c, e.shiftKey ? -1 : 1);
    }
    if (!canEdit() || mod || e.altKey) return;
    if (['Enter', 'F2', ' '].includes(e.key)) { e.preventDefault(); openEditor(r, c); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit(eachSelected((row, col) => patch('cell', `${row}:${col.id}`, ''))); }
    else if (e.key === 'Process') openEditor(r, c, ''); // an input method is about to compose text
    else if (e.key.length === 1) { e.preventDefault(); openEditor(r, c, e.key); }
  });

  // Resizing: drag the edge of a column header or row number. All selected ones follow.
  $('grid').addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip, .row-grip');
    if (!grip) return;
    e.preventDefault();
    const isRow = grip.classList.contains('row-grip');
    const at = Number(isRow ? grip.parentElement.dataset.r : grip.parentElement.dataset.c);
    const s = selection();
    const list = isRow ? view.rows : view.cols;
    const [whole, first, last] = isRow ? [s?.wholeRows, s?.r1, s?.r2] : [s?.wholeCols, s?.c1, s?.c2];
    const items = whole && at >= first && at <= last ? list.slice(first, last + 1) : [list[at]];
    const before = isRow ? grip.parentElement.offsetHeight : list[at].width;
    const start = isRow ? e.clientY : e.clientX;
    let size = before;
    resizing = true;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('dragging');
    const onMove = (ev) => {
      const wanted = before + (isRow ? ev.clientY : ev.clientX) - start;
      size = isRow ? clamp(wanted, MIN_HEIGHT, MAX_HEIGHT) : clamp(wanted, MIN_WIDTH, MAX_WIDTH);
      if (isRow) for (const row of items) $('grid').tBodies[0].rows[view.rowAt.get(row.id)].style.setProperty('--row', `${size}px`);
      else { for (const col of items) col.width = size; sizeColumns(); }
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('lostpointercapture', () => {
      grip.removeEventListener('pointermove', onMove);
      grip.classList.remove('dragging');
      resizing = false;
      if (size !== before) resize(isRow ? 'row' : 'column', items, size);
    }, { once: true });
  });

  let reopening = null;
  document.addEventListener('pointerdown', (e) => {
    if (editor && !editor.td.contains(e.target) && !$('picker').contains(e.target)) closeEditor(true);
    if (!$('menu').contains(e.target)) closeMenu();
    reopening = panelOpener?.contains(e.target) ? panelOpener : null; // a second click on its button closes a panel
    if (!$('panel').contains(e.target)) closePanel();
  }, true);
  $('picker').addEventListener('mousedown', (e) => e.preventDefault()); // keep the cursor in the cell

  $('scroller').addEventListener('scroll', () => {
    const menu = $('menu');
    if (!menu.hidden) {
      const { top, left } = menu.anchor.getBoundingClientRect();
      if (top !== menu.anchorTop || left !== menu.anchorLeft) closeMenu();
    }
    if (!editor) return;
    const rect = editor.td.getBoundingClientRect();
    const seen = $('scroller').getBoundingClientRect();
    if (rect.bottom < seen.top + 36 || rect.top > seen.bottom) $('picker').hidden = true;
    else placePicker();
  }, { passive: true });
  addEventListener('resize', () => {
    closeMenu();
    if (!matchMedia('(pointer: coarse)').matches) closePanel(); // on a phone this is the keyboard opening
    if (view.cols.length) sizeColumns();
    if (editor) placePicker();
  });

  $('menu').addEventListener('keydown', (e) => {
    const items = [...$('menu').querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') items[(i + 1) % items.length].focus();
    else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length].focus();
    else if (e.key === 'Escape' || e.key === 'Tab') closeMenu(true);
    else return;
    e.preventDefault();
  });

  document.addEventListener('keydown', (e) => {
    if ($('panel').hidden) return;
    if (e.key === 'Escape' || (e.key === 'Enter' && e.target.matches('#panel input'))) { e.preventDefault(); closePanel(true); }
  });

  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || document.querySelector('dialog[open]')) return;
    const pressed = e.key.toLowerCase();
    if (pressed === 's' && canEdit()) { e.preventDefault(); closeEditor(true); return; } // it saves by itself
    if (e.target.matches('input')) return; // typing: leave undo to the text field
    if (pressed === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (pressed === 'y') { e.preventDefault(); redo(); }
    else if (['b', 'i', 'u'].includes(pressed) && canEdit()) { e.preventDefault(); toggleLook(pressed); }
    else if (pressed === '\\' && canEdit()) { e.preventDefault(); format(PLAIN); }
  });

  const onCells = () => active && !editor && !document.activeElement?.closest('input, dialog, #panel, #menu');
  let clipboard = null; // what was last copied here, with formatting

  function copy(e) {
    const s = selection();
    const cells = [];
    for (let r = s.r1; r <= s.r2; r++) {
      const line = [];
      for (let c = s.c1; c <= s.c2; c++) line.push({ text: cellText(r, c), look: lookOf(view.rows[r].id, view.cols[c]) });
      cells.push(line);
    }
    clipboard = { cells, text: cells.map((line) => line.map((x) => x.text).join('\t')).join('\n') };
    e.preventDefault();
    e.clipboardData.setData('text/plain', clipboard.text);
  }

  document.addEventListener('copy', (e) => { if (onCells()) copy(e); });
  document.addEventListener('cut', (e) => {
    if (!onCells() || !canEdit()) return;
    copy(e);
    commit(eachSelected((row, col) => patch('cell', `${row}:${col.id}`, '')));
  });

  document.addEventListener('paste', (e) => {
    if (!onCells() || !canEdit()) return;
    e.preventDefault();
    const text = e.clipboardData.getData('text').replace(/\r\n?/g, '\n');
    const own = clipboard?.text === text ? clipboard.cells : null; // copied from this sheet: bring the formatting too
    let block = own || text.replace(/\n$/, '').split('\n').map((line) => line.split('\t').map((t) => ({ text: t })));
    const s = selection();
    if (s.many && block.length === 1 && block[0].length === 1) { // one value fills the whole selection
      block = Array.from({ length: s.r2 - s.r1 + 1 }, () => Array(s.c2 - s.c1 + 1).fill(block[0][0]));
    }
    const missing = Math.max(0, s.r1 + block.length - view.rows.length);
    const added = insertRows(allRows().length, missing);
    const rowIds = [...view.rows.map((row) => row.id), ...added.slice(added.length - missing).map((p) => p.id)];
    const patches = [...added];
    block.forEach((line, dr) => line.forEach((cell, dc) => {
      const col = view.cols[s.c1 + dc];
      if (!col) return;
      patches.push(cellPatch(rowIds[s.r1 + dr], col, cell.text));
      if (cell.look) patches.push(lookPatch(rowIds[s.r1 + dr], col.id, cell.look));
    }));
    commit(patches);
    const last = [Math.min(view.rows.length, s.r1 + block.length) - 1, Math.min(view.cols.length, s.c1 + block[0].length) - 1];
    select(s.r1, s.c1, ...last);
  });

  $('titleInput').addEventListener('change', (e) => {
    commit([patch('sheet', 'main', { title: e.target.value.trim() || 'Untitled sheet' })]);
    e.target.value = title();
  });
  $('titleInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  $('emptyBtn').addEventListener('click', () => { if (allCols().length) showAllColumns(); else openColumnDialog(null); });
  $('addRowsBtn').addEventListener('click', () => commit(insertRows(allRows().length, 20)));

  // The toolbar leaves the selection alone, so several settings can be applied in a row.
  $('tools').addEventListener('mousedown', (e) => { if (!e.target.matches('input')) e.preventDefault(); });
  $('tools').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const { look, size, color } = button.dataset;
    const wasOpen = reopening === button;
    reopening = null;
    if (look) {
      const [k, v] = look.split(':');
      if (k === 'clear') format(PLAIN); else if (v) format({ [k]: v }); else toggleLook(k);
    } else if (size) setSize((activeLook()?.size ?? PLAIN.size) + Number(size));
    else if (wasOpen) return;
    else if (color) openColors(button);
    else if (button.id === 'columnsBtn') openColumns(button);
    else if (button.id === 'filterBtn') {
      openMenu(button, allCols().map((col) => ({ label: col.name, run: () => openFilter(button.getBoundingClientRect(), col, button) })));
    }
  });
  $('sizeInput').addEventListener('change', (e) => setSize(parseFloat(e.target.value)));
  $('sizeInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); markActive(true); }
  });
  $('search').addEventListener('input', (e) => { search = e.target.value; applyView(); });

  $('sizeForm').addEventListener('submit', () => {
    const size = parseFloat($('sizeValue').value);
    resize(sizeTarget.kind, sizeTarget.items, Number.isFinite(size) ? size : null);
  });
  $('addOptionBtn').addEventListener('click', () => addOptionRow());
  $('shareBtn').addEventListener('click', async () => {
    const link = location.origin + location.pathname;
    try {
      await navigator.clipboard.writeText(link);
      toast('Link copied. Anyone with it can view the sheet.');
    } catch { prompt('Copy this link:', link); }
  });

  $('columnForm').addEventListener('submit', applyColumnDialog);
  $('columnName').addEventListener('input', (e) => { $('dateHint').hidden = !isDateColumn(e.target.value); });
  $('columnName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !dialogTarget.id) {
      e.preventDefault();
      $('optionRows').querySelector('input')?.focus();
    }
  });
  $('signInBtn').addEventListener('click', () => {
    $('passwordInput').value = '';
    $('signInError').hidden = true;
    $('signInDialog').showModal();
  });
  $('signInForm').addEventListener('submit', (e) => { e.preventDefault(); signIn(); });
  $('signOutBtn').addEventListener('click', signOut);
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  addEventListener('pagehide', () => closeEditor(true));
  addEventListener('beforeunload', (e) => {
    closeEditor(true);
    if (pending.size) e.preventDefault();
  });

  renderBar();
  start();
})();
