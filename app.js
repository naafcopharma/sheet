(() => {
  'use strict';

  const COLORS = ['blue', 'yellow', 'green', 'red', 'purple', 'orange', 'teal', 'gray'];
  const NEW_SHEET_ROWS = 30;
  const MIN_WIDTH = 70;
  const MAX_WIDTH = 800;
  const UNDO_LIMIT = 200;
  const PAGE = 1000;       // rows per read: Supabase returns at most this many at a time
  const WRITE_CHUNK = 500;
  const RECHECK_MS = 60_000;

  const $ = (id) => document.getElementById(id);
  const { url = '', key = '' } = window.SHEET_CONFIG || {};
  const db = url && key ? window.supabase.createClient(url, key) : null;
  const isLocal = !db;     // not connected yet: works in this browser only

  /* ---------- data ----------
     Four kinds of record, each a Map of id -> value. Columns and rows are only
     ever marked deleted, so undo works and nobody's cells are lost.
       sheet   'main'        -> { title }
       column  id            -> { name, width, options, position, deleted }
       row     id            -> { position, deleted }
       cell    'row:column'  -> text                                          */

  const KINDS = ['sheet', 'column', 'row', 'cell']; // write order: cells need their row and column first
  const data = { sheet: new Map(), column: new Map(), row: new Map(), cell: new Map() };
  const revs = new Map();     // 'kind id' -> newest version number seen from the server
  const pending = new Map();  // 'kind id' -> [kind, id] changed here, not yet confirmed by the server

  const TABLES = {
    sheet: {
      name: 'sheet_info', keys: ['id'],
      idOf: (r) => r.id,
      read: (r) => ({ title: r.title }),
      write: (id, v) => ({ id, title: v.title }),
    },
    column: {
      name: 'sheet_columns', keys: ['id'],
      idOf: (r) => r.id,
      read: (r) => ({ name: r.name, width: r.width, options: cleanOptions(r.options), position: r.position, deleted: r.deleted }),
      write: (id, v) => ({ id, name: v.name, width: v.width, options: v.options, position: v.position, deleted: v.deleted }),
    },
    row: {
      name: 'sheet_rows', keys: ['id'],
      idOf: (r) => r.id,
      read: (r) => ({ position: r.position, deleted: r.deleted }),
      write: (id, v) => ({ id, position: v.position, deleted: v.deleted }),
    },
    cell: {
      name: 'sheet_cells', keys: ['row_id', 'column_id'],
      idOf: (r) => `${r.row_id}:${r.column_id}`,
      read: (r) => r.value,
      write: (id, v) => { const [row_id, column_id] = id.split(':'); return { row_id, column_id, value: v }; },
    },
  };

  let view = { rows: [], cols: [], rowAt: new Map(), colAt: new Map() }; // what is on screen, in order
  let user = null;
  let isEditor = false;
  let loaded = false;
  let live = false;
  let sending = false;
  let retryTimer = null;
  let retryWait = 2000;
  let loadError = '';
  let sendError = '';
  let undoStack = [];
  let redoStack = [];
  let active = null;        // { row, col } ids of the selected cell
  let editor = null;
  let resizing = false;
  let redrawTimer = null;

  const canEdit = () => loaded && (isLocal || isEditor);
  const title = () => data.sheet.get('main')?.title || 'Untitled sheet';
  const cellId = (r, c) => `${view.rows[r].id}:${view.cols[c].id}`;
  const cellText = (r, c) => data.cell.get(cellId(r, c)) || '';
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
    const empty = kind === 'cell' ? '' : kind === 'sheet' ? { title: title() } : { ...after, deleted: true };
    return { kind, id, before: now ?? empty, after };
  };

  function commit(patches) {
    patches = patches.filter((p) => !equal(p.before, p.after));
    if (!patches.length) return;
    undoStack.push(patches);
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack = [];
    write(patches);
  }

  function write(patches) {
    for (const { kind, id, after } of patches) {
      data[kind].set(id, after);
      if (!isLocal) pending.set(`${kind} ${id}`, [kind, id]);
    }
    keep();
    if (patches.every((p) => p.kind === 'cell')) {
      for (const p of patches) drawCellById(p.id);
      renderBar();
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
  const undo = () => timeTravel(undoStack, redoStack, 'before');
  const redo = () => timeTravel(redoStack, undoStack, 'after');

  /** Keeps unsent work (or, when not connected, the whole sheet) in this browser. */
  function keep() {
    if (isLocal) store.set('sheet-local', KINDS.map((k) => [...data[k]]));
    else if (pending.size) store.set('sheet-unsent', [...pending.values()].map(([kind, id]) => [kind, id, data[kind].get(id)]));
    else store.remove('sheet-unsent');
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
    if (equal(data[kind].get(id), value)) return false;
    data[kind].set(id, value);
    return true;
  }

  async function readTable(kind) {
    const { name, keys } = TABLES[kind];
    const all = [];
    for (;;) {
      let query = db.from(name).select('*');
      for (const k of keys) query = query.order(k);
      const page = check(await query.range(all.length, all.length + PAGE - 1));
      all.push(...page);
      if (page.length < PAGE) return all;
    }
  }

  async function pull() {
    try {
      const tables = await Promise.all(KINDS.map(readTable));
      let changed = false;
      KINDS.forEach((kind, i) => { for (const r of tables[i]) if (receive(kind, r)) changed = true; });
      const first = !loaded;
      loaded = true;
      loadError = '';
      if (first) restoreUnsent();
      if (first || changed) scheduleRender(0); else renderBar();
    } catch (err) {
      loadError = err.code === 'PGRST205' || err.code === '42P01'
        ? 'The database isn’t set up yet. Run setup.sql in Supabase.'
        : 'Can’t reach the sheet right now. Trying again…';
      renderBar();
    }
  }

  function restoreUnsent() {
    if (!isEditor) return;
    for (const [kind, id, value] of store.get('sheet-unsent') || []) {
      if (!data[kind] || value == null) continue;
      data[kind].set(id, value);
      pending.set(`${kind} ${id}`, [kind, id]);
    }
    send();
  }

  async function send() {
    if (isLocal || !isEditor || sending || !pending.size) return;
    clearTimeout(retryTimer);
    sending = true;
    renderBar();
    try {
      for (const kind of KINDS) {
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
    for (const kind of KINDS) {
      channel = channel.on('postgres_changes', { event: '*', schema: 'public', table: TABLES[kind].name }, (msg) => {
        if (!loaded || msg.eventType === 'DELETE' || !receive(kind, msg.new)) return;
        if (kind === 'cell') drawCellById(TABLES.cell.idOf(msg.new), true);
        else scheduleRender();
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
    if (isLocal) {
      (store.get('sheet-local') || []).forEach((entries, i) => { data[KINDS[i]] = new Map(entries); });
      loaded = true;
      render();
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
        if (isEditor && loaded) { restoreUnsent(); render(); }
      }
      if (!loaded || !live) pull();
    }, RECHECK_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { pull(); send(); } });
    addEventListener('online', () => { pull(); send(); });
    addEventListener('offline', renderBar);
  }

  /* ---------- drawing ---------- */

  function render() {
    renderBar();
    renderGrid();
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
    $('undoBtn').hidden = $('redoBtn').hidden = !edit;
    $('undoBtn').disabled = !undoStack.length;
    $('redoBtn').disabled = !redoStack.length;
    $('signInBtn').hidden = isLocal || Boolean(user);
    $('signOutBtn').hidden = isLocal || !user;
    $('shareBtn').hidden = isLocal;

    const error = loadError || (pending.size ? sendError : '');
    const s = $('status');
    s.className = error ? 'bad' : '';
    s.textContent = error || (!loaded ? 'Loading…'
      : isLocal ? 'Not connected yet. Changes stay in this browser.'
      : edit ? (pending.size ? 'Saving…' : 'All changes saved')
      : user ? 'View only. This account hasn’t been given edit access.'
      : live ? 'View only. Updates live.' : 'View only');
  }

  const inOrder = (map) => [...map].filter(([, v]) => !v.deleted)
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));

  function renderGrid() {
    closeMenu();
    const old = view;
    const typing = editor && { row: old.rows[editor.r].id, focused: document.activeElement === editor.input,
      from: editor.input.selectionStart, to: editor.input.selectionEnd };
    const rows = inOrder(data.row);
    const cols = inOrder(data.column);
    view = {
      rows, cols,
      rowAt: new Map(rows.map((r, i) => [r.id, i])),
      colAt: new Map(cols.map((c, i) => [c.id, i])),
    };

    const edit = canEdit();
    $('scroller').hidden = !loaded || !cols.length;
    $('empty').hidden = !loaded || cols.length > 0;
    $('emptyTitle').textContent = edit ? 'Start with a column' : 'Nothing here yet';
    $('emptyText').textContent = edit
      ? 'Name it, then list the options people can pick. Cells also accept anything you type.'
      : 'Columns will appear here as soon as someone adds them.';
    $('emptyBtn').hidden = !edit;
    $('addRowsBtn').hidden = !edit;

    const grid = $('grid');
    const hadFocus = grid.contains(document.activeElement);
    if (active) {
      // Follow the selected cell if it moved; if it is gone, select what took its place.
      const r = view.rowAt.get(active.row) ?? Math.min(old.rowAt.get(active.row) ?? 0, rows.length - 1);
      const c = view.colAt.get(active.col) ?? Math.min(old.colAt.get(active.col) ?? 0, cols.length - 1);
      active = rows[r] && cols[c] ? { row: rows[r].id, col: cols[c].id } : null;
    }
    if (!cols.length) { closeEditor(false); grid.replaceChildren(); return; }
    grid.className = edit ? 'editable' : '';

    const head = el('tr', {}, el('th', { class: 'gutter', 'aria-label': 'Row number' }));
    cols.forEach((col, c) => {
      const label = el('span', { title: col.name }, col.name);
      head.append(el('th', { scope: 'col', 'data-c': c },
        edit
          ? el('button', { class: 'col-btn', type: 'button', 'aria-haspopup': 'menu' }, label, caret())
          : el('div', { class: 'col-label' }, label),
        edit ? el('div', { class: 'grip' }) : null));
    });
    head.append(el('th', { class: 'tail' }, edit
      ? el('button', { class: 'btn quiet', type: 'button', onclick: () => openColumnDialog(null) }, 'Add column')
      : null));

    const body = el('tbody');
    rows.forEach((_, r) => {
      const n = String(r + 1);
      const tr = el('tr', {}, el('th', { class: 'gutter', scope: 'row' }, edit
        ? el('button', { type: 'button', 'aria-label': `Row ${n} actions`, 'aria-haspopup': 'menu', tabindex: -1 }, n)
        : n));
      cols.forEach((_, c) => tr.append(el('td', { class: 'cell', role: 'gridcell', tabindex: -1, 'data-r': r, 'data-c': c })));
      tr.append(el('td', { class: 'tail' }));
      body.append(tr);
    });

    grid.replaceChildren(
      el('colgroup', {}, el('col'), ...cols.map(() => el('col')), el('col')),
      el('thead', {}, head), body);
    sizeColumns();
    for (let r = 0; r < rows.length; r++) for (let c = 0; c < cols.length; c++) drawCell(r, c);
    if (active) markActive(hadFocus && !typing);
    else cellAt(0, 0)?.setAttribute('tabindex', 0);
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
    td.classList.toggle('has-list', isDate || col.options.length > 0);
    td.replaceChildren(
      el('span', { class: 'val', title: value || null }, option ? chip(option) : value),
      ...(isDate ? [calendarIcon()] : col.options.length ? [caret()] : []));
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

  function markActive(focus) {
    const grid = $('grid');
    grid.querySelectorAll('.on').forEach((n) => n.classList.remove('on'));
    grid.querySelectorAll('td[tabindex="0"]').forEach((n) => n.setAttribute('tabindex', -1));
    const at = where();
    const td = at && cellAt(at.r, at.c);
    if (!td) return;
    td.classList.add('on');
    td.parentElement.classList.add('on');
    grid.tHead.rows[0].cells[at.c + 1].classList.add('on');
    td.setAttribute('tabindex', 0);
    if (focus) { td.focus({ preventScroll: true }); reveal(td); }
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
      'aria-label': `${col.name}, row ${r + 1}`,
    });
    input.value = typed ?? original;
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

  function insertRows(index, count) {
    const { slots, patches } = openSlots('row', view.rows, index, count);
    return [...patches, ...slots.map((position) => patch('row', newId(), { position, deleted: false }))];
  }

  function moveColumn(c, to) {
    const others = view.cols.filter((_, i) => i !== c);
    const { slots, patches } = openSlots('column', others, to, 1);
    const { id } = view.cols[c];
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
    if (refocus) menu.anchor.focus();
  }

  function columnMenu(anchor, c) {
    const col = view.cols[c];
    openMenu(anchor, [
      { label: 'Edit name and options', run: () => openColumnDialog(col.id) },
      '-',
      { label: 'Insert column left', run: () => openColumnDialog(null, c) },
      { label: 'Insert column right', run: () => openColumnDialog(null, c + 1) },
      c > 0 && { label: 'Move left', run: () => moveColumn(c, c - 1) },
      c < view.cols.length - 1 && { label: 'Move right', run: () => moveColumn(c, c + 1) },
      '-',
      { label: 'Delete column', danger: true, run: () => {
        commit([patch('column', col.id, { ...data.column.get(col.id), deleted: true })]);
        toast(`Deleted “${col.name}”.`, { label: 'Undo', run: undo });
      } },
    ]);
  }

  function rowMenu(anchor, r) {
    const { id } = view.rows[r];
    openMenu(anchor, [
      { label: 'Insert row above', run: () => commit(insertRows(r, 1)) },
      { label: 'Insert row below', run: () => commit(insertRows(r + 1, 1)) },
      '-',
      { label: 'Delete row', danger: true, run: () => {
        commit([patch('row', id, { ...data.row.get(id), deleted: true })]);
        toast(`Deleted row ${r + 1}.`, { label: 'Undo', run: undo });
      } },
    ]);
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

  function openColumnDialog(id, index = view.cols.length) {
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
    const { slots, patches } = openSlots('column', view.cols, clamp(index, 0, view.cols.length), 1);
    const colId = newId();
    commit([
      ...patches,
      patch('column', colId, { name: name || `Column ${view.cols.length + 1}`, width: 180, options, position: slots[0], deleted: false }),
      ...(view.rows.length ? [] : insertRows(0, NEW_SHEET_ROWS)),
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
      if (loaded) restoreUnsent(); else await pull();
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

  $('grid').addEventListener('click', (e) => {
    const td = e.target.closest('td.cell');
    if (td) {
      const r = Number(td.dataset.r);
      const c = Number(td.dataset.c);
      if (!canEdit()) moveTo(r, c);
      else if (editor?.td !== td) openEditor(r, c);
      return;
    }
    if (!canEdit()) return;
    const colBtn = e.target.closest('.col-btn');
    if (colBtn) return columnMenu(colBtn, Number(colBtn.parentElement.dataset.c));
    const rowBtn = e.target.closest('.gutter button');
    if (rowBtn) rowMenu(rowBtn, rowBtn.closest('tr').sectionRowIndex);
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
    const go = {
      ArrowUp: [mod ? 0 : r - 1, c], ArrowDown: [mod ? Infinity : r + 1, c],
      ArrowLeft: [r, mod ? 0 : c - 1], ArrowRight: [r, mod ? Infinity : c + 1],
      Home: [mod ? 0 : r, 0], End: [mod ? Infinity : r, Infinity],
      PageUp: [r - page, c], PageDown: [r + page, c],
    }[e.key];
    if (go) { e.preventDefault(); return moveTo(...go); }
    if (e.key === 'Tab') {
      const n = r * view.cols.length + c + (e.shiftKey ? -1 : 1);
      if (n < 0 || n >= view.rows.length * view.cols.length) return; // let focus leave the grid
      e.preventDefault();
      return step(r, c, e.shiftKey ? -1 : 1);
    }
    if (!canEdit() || mod || e.altKey) return;
    if (['Enter', 'F2', ' '].includes(e.key)) { e.preventDefault(); openEditor(r, c); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit([patch('cell', cellId(r, c), '')]); }
    else if (e.key === 'Process') openEditor(r, c, ''); // an input method is about to compose text
    else if (e.key.length === 1) { e.preventDefault(); openEditor(r, c, e.key); }
  });

  // Resizing: drag the edge of a column header.
  $('grid').addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip) return;
    e.preventDefault();
    const col = view.cols[Number(grip.parentElement.dataset.c)];
    const before = col.width;
    const startX = e.clientX;
    resizing = true;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('dragging');
    const onMove = (ev) => { col.width = clamp(Math.round(before + ev.clientX - startX), MIN_WIDTH, MAX_WIDTH); sizeColumns(); };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('lostpointercapture', () => {
      grip.removeEventListener('pointermove', onMove);
      grip.classList.remove('dragging');
      resizing = false;
      commit([patch('column', col.id, { ...data.column.get(col.id), width: col.width })]);
    }, { once: true });
  });

  document.addEventListener('pointerdown', (e) => {
    if (editor && !editor.td.contains(e.target) && !$('picker').contains(e.target)) closeEditor(true);
    if (!$('menu').contains(e.target)) closeMenu();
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
    if (!(e.ctrlKey || e.metaKey) || document.querySelector('dialog[open]')) return;
    const pressed = e.key.toLowerCase();
    if (pressed === 's' && canEdit()) { e.preventDefault(); closeEditor(true); return; } // it saves by itself
    if (e.target.matches('input')) return; // typing: leave undo to the text field
    if (pressed === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (pressed === 'y') { e.preventDefault(); redo(); }
  });

  const onActiveCell = () => active && !editor && document.activeElement?.matches('td.cell.on');

  document.addEventListener('copy', (e) => {
    if (!onActiveCell() || String(getSelection())) return;
    e.preventDefault();
    const { r, c } = where();
    e.clipboardData.setData('text/plain', cellText(r, c));
  });

  document.addEventListener('paste', (e) => {
    if (!onActiveCell() || !canEdit()) return;
    e.preventDefault();
    const block = e.clipboardData.getData('text').replace(/\r?\n$/, '').split(/\r?\n/).map((line) => line.split('\t'));
    const { r, c } = where();
    const missing = Math.max(0, r + block.length - view.rows.length);
    const added = insertRows(view.rows.length, missing);
    const rowIds = [...view.rows.map((row) => row.id), ...added.slice(added.length - missing).map((p) => p.id)];
    commit([
      ...added,
      ...block.flatMap((cells, dr) => cells
        .map((text, dc) => view.cols[c + dc] && cellPatch(rowIds[r + dr], view.cols[c + dc], text))
        .filter(Boolean)),
    ]);
    markActive(true);
  });

  $('titleInput').addEventListener('change', (e) => {
    commit([patch('sheet', 'main', { title: e.target.value.trim() || 'Untitled sheet' })]);
    e.target.value = title();
  });
  $('titleInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  $('emptyBtn').addEventListener('click', () => openColumnDialog(null));
  $('addRowsBtn').addEventListener('click', () => commit(insertRows(view.rows.length, 20)));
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
