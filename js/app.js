import * as duckdb from '../vendor/duckdb-browser.mjs';

const MAX_PREVIEW_ROWS = 1000;
const $ = (id) => document.getElementById(id);

const ui = {
  shell: document.querySelector('.app-shell'),
  engineChip: $('engineChip'),
  engineText: $('engineText'),
  engineStatus: $('statusEngine'),
  cursorStatus: $('statusCursor'),
  rowsStatus: $('statusRows'),
  timeStatus: $('statusTime'),
  tableTree: $('tableTree'),
  tableCount: $('tableCount'),
  historyList: $('historyList'),
  queryTabs: $('queryTabs'),
  sqlEditor: $('sqlEditor'),
  lineNumbers: $('lineNumbers'),
  runBtn: $('runBtn'),
  resultBody: $('resultBody'),
  resultMeta: $('resultMeta'),
  dropOverlay: $('dropOverlay'),
  toastContainer: $('toastContainer'),
  helpModal: $('helpModal'),
  exampleSelect: $('exampleSelect'),
  fileInput: $('fileInput'),
  dbFileInput: $('dbFileInput'),
};

const state = {
  db: null,
  conn: null,
  worker: null,
  version: '',
  ready: false,
  readOnly: false,
  databaseLabel: '内存数据库',
  opfsFile: null,
  tabs: [],
  activeTabId: null,
  tables: [],
  tableFiles: new Map(),
  history: [],
  fileCounter: 0,
  tabCounter: 0,
};

function activeTab() {
  return state.tabs.find((tab) => tab.id === state.activeTabId) || null;
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function absolute(path) {
  return new URL(path, location.href).href;
}

function toast(message, kind = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  ui.toastContainer.appendChild(node);
  setTimeout(() => node.remove(), kind === 'error' ? 6000 : 3200);
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function safeFileName(name) {
  let base = name.replace(/\.[^.]+$/, '').normalize('NFKC');
  base = base.replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^_+|_+$/g, '');
  return base || '导入数据';
}

function uniqueTableName(base) {
  let candidate = base;
  let n = 2;
  const existing = new Set(state.tables.map((t) => t.table_name));
  while (existing.has(candidate)) {
    candidate = `${base}_${n++}`;
  }
  return candidate;
}

function formatCell(value, type = '') {
  if (value === null || value === undefined) return { text: 'NULL', cls: 'cell-null' };
  // Arrow 对 128 位整数/Decimal 的 toJSON 会额外包一层或多层引号，这里还原为纯数字显示
  if (typeof value === 'string' && /Int128|Uint128|HugeInt|Decimal|BigInt/i.test(type)) {
    let raw = value;
    for (let i = 0; i < 3 && raw.startsWith('"'); i += 1) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === 'string') raw = parsed;
        else { raw = String(parsed); break; }
      } catch { break; }
    }
    if (/^-?[\d.]+$/.test(raw)) return { text: raw, cls: 'cell-num' };
  }
  if (typeof value === 'bigint') return { text: value.toString(), cls: 'cell-num' };
  if (typeof value === 'number') {
    if (/Date|Timestamp/i.test(type) && Number.isFinite(value)) {
      const millis = /Date(32|Day)/i.test(type) ? value * 86400000 : value;
      const date = new Date(millis);
      if (!Number.isNaN(date.getTime())) return { text: date.toISOString(), cls: '' };
    }
    return { text: String(value), cls: 'cell-num' };
  }
  if (typeof value === 'boolean') return { text: String(value), cls: '' };
  if (value instanceof Date) return { text: value.toISOString(), cls: '' };
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const size = value instanceof ArrayBuffer ? value.byteLength : value.byteLength;
    return { text: `[二进制 ${size} 字节]`, cls: '' };
  }
  if (typeof value === 'object') {
    // Arrow DecimalBigNum 的 JSON 表示带多余引号，直接用其数值字符串
    if (value?.constructor?.name === 'DecimalBigNum' || /Decimal/i.test(type)) {
      const decimalText = String(value);
      if (/^-?[\d.]+$/.test(decimalText)) return { text: decimalText, cls: 'cell-num' };
    }
    let text;
    try {
      text = JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    } catch {
      text = String(value);
    }
    text = text || String(value);
    if (text.length > 240) text = `${text.slice(0, 240)}…`;
    return { text, cls: '' };
  }
  return { text: String(value), cls: '' };
}

/* ---------------- 标签页 ---------------- */

function newTab(sql = '') {
  state.tabCounter += 1;
  const tab = { id: uid('tab'), title: `查询 ${state.tabCounter}`, sql, ranSql: '', result: null, error: null };
  state.tabs.push(tab);
  state.activeTabId = tab.id;
  renderTabs();
  syncEditorFromTab();
  ui.sqlEditor.focus();
}

function closeTab(id) {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  if (state.tabs.length === 1) {
    state.tabs[index].sql = '';
    state.tabs[index].result = null;
    state.tabs[index].error = null;
  } else {
    state.tabs.splice(index, 1);
    if (state.activeTabId === id) {
      state.activeTabId = state.tabs[Math.max(0, index - 1)].id;
    }
  }
  renderTabs();
  syncEditorFromTab();
}

function renderTabs() {
  ui.queryTabs.replaceChildren();
  for (const tab of state.tabs) {
    const btn = document.createElement('button');
    btn.className = `query-tab${tab.id === state.activeTabId ? ' active' : ''}`;
    btn.dataset.id = tab.id;

    const label = document.createElement('span');
    label.textContent = tab.title;
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '×';
    close.dataset.close = tab.id;
    close.title = '关闭标签页';

    btn.append(label, close);
    ui.queryTabs.appendChild(btn);
  }
}

function syncEditorFromTab() {
  const tab = activeTab();
  ui.sqlEditor.value = tab ? tab.sql : '';
  updateLineNumbers();
  updateCursorStatus();
  renderResult();
}

function updateLineNumbers() {
  const count = ui.sqlEditor.value.split('\n').length;
  ui.lineNumbers.textContent = Array.from({ length: Math.max(1, count) }, (_, i) => i + 1).join('\n');
  ui.lineNumbers.scrollTop = ui.sqlEditor.scrollTop;
}

function updateCursorStatus() {
  const before = ui.sqlEditor.value.slice(0, ui.sqlEditor.selectionStart);
  const lines = before.split('\n');
  ui.cursorStatus.textContent = `行 ${lines.length} · 列 ${lines[lines.length - 1].length + 1}`;
}

/* ---------------- 查询 ---------------- */

async function runQuery() {
  if (!state.ready) {
    toast('DuckDB 引擎尚未就绪，请稍候', 'error');
    return;
  }
  const tab = activeTab();
  const sql = ui.sqlEditor.value.trim();
  if (!tab || !sql) {
    toast('请先输入 SQL', 'error');
    return;
  }
  if (state.readOnly && /^\s*(create|insert|update|delete|drop|alter|truncate|attach|detach|copy|vacuum|checkpoint)\b/i.test(sql)) {
    tab.sql = ui.sqlEditor.value;
    tab.error = '当前为只读模式，不能执行写入语句。';
    tab.result = null;
    renderResult();
    toast('只读模式下不能执行写入语句', 'error');
    return;
  }

  tab.sql = ui.sqlEditor.value;
  tab.ranSql = sql;
  ui.runBtn.disabled = true;
  ui.runBtn.textContent = '执行中…';

  try {
    const started = performance.now();
    const table = await state.conn.query(sql);
    const elapsed = performance.now() - started;

    const fields = table.schema.fields.map((field) => ({ name: field.name, type: field.type.toString() }));
    const totalRows = table.numRows;
    const previewCount = Math.min(totalRows, MAX_PREVIEW_ROWS);
    const rows = table.slice(0, previewCount).toArray().map((row) => row.toJSON());

    tab.result = { fields, rows, totalRows, truncated: totalRows > previewCount, elapsed };
    tab.error = null;

    addHistory(sql);
    renderResult();
    await refreshTables();
    toast(`查询成功 · ${totalRows} 行 · ${elapsed.toFixed(0)} ms`, 'success');
  } catch (error) {
    tab.result = null;
    tab.error = error?.message || String(error);
    renderResult();
    toast('查询失败，请查看错误信息', 'error');
  } finally {
    ui.runBtn.disabled = false;
    ui.runBtn.textContent = '▶ 执行查询';
  }
}

function setResultView(view) {
  document.querySelectorAll('.result-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  renderResult();
}

function currentResultView() {
  return document.querySelector('.result-tab.active')?.dataset.view || 'result';
}

function renderResult() {
  const tab = activeTab();
  ui.resultBody.replaceChildren();

  if (!tab) return;
  if (tab.error) {
    ui.resultMeta.textContent = '执行失败';
    ui.rowsStatus.textContent = '— 行';
    ui.timeStatus.textContent = '— ms';
    const box = document.createElement('div');
    box.className = 'error-box';
    const title = document.createElement('strong');
    title.textContent = '查询出错';
    const pre = document.createElement('pre');
    pre.textContent = tab.error;
    box.append(title, pre);
    ui.resultBody.appendChild(box);
    return;
  }
  if (!tab.result) {
    ui.resultMeta.textContent = '尚未执行查询';
    ui.rowsStatus.textContent = '— 行';
    ui.timeStatus.textContent = '— ms';
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '<div class="empty-icon">⌁</div><div class="empty-title">结果将显示在这里</div><div class="empty-desc">输入 SQL 并执行，或点击左侧「载入示例数据」快速体验。</div>';
    ui.resultBody.appendChild(empty);
    return;
  }

  const result = tab.result;
  ui.resultMeta.textContent = `${result.totalRows} 行 · ${result.elapsed.toFixed(0)} ms`;
  ui.rowsStatus.textContent = `${result.totalRows} 行`;
  ui.timeStatus.textContent = `${result.elapsed.toFixed(0)} ms`;

  if (currentResultView() === 'schema') {
    renderSchema(result);
    return;
  }

  if (result.truncated) {
    const notice = document.createElement('div');
    notice.className = 'notice-bar';
    notice.textContent = `结果共 ${result.totalRows} 行，表格仅预览前 ${MAX_PREVIEW_ROWS} 行；导出功能不受此限制。`;
    ui.resultBody.appendChild(notice);
  }

  if (result.fields.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '<div class="empty-icon">✓</div><div class="empty-title">执行成功</div><div class="empty-desc">该语句没有返回结果集。</div>';
    ui.resultBody.appendChild(empty);
    return;
  }

  const scroll = document.createElement('div');
  scroll.className = 'table-scroll';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');

  const idxHead = document.createElement('th');
  idxHead.className = 'row-index';
  idxHead.textContent = '#';
  headRow.appendChild(idxHead);

  for (const field of result.fields) {
    const th = document.createElement('th');
    th.textContent = field.name;
    th.title = field.type;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);

  const tbody = document.createElement('tbody');
  for (let i = 0; i < result.rows.length; i += 1) {
    const row = result.rows[i];
    const tr = document.createElement('tr');
    const idx = document.createElement('td');
    idx.className = 'row-index';
    idx.textContent = String(i + 1);
    tr.appendChild(idx);

    for (const field of result.fields) {
      const cell = formatCell(row[field.name], field.type);
      const td = document.createElement('td');
      td.textContent = cell.text;
      if (cell.cls) td.className = cell.cls;
      td.title = cell.text.length > 40 ? cell.text : '';
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.append(thead, tbody);
  scroll.appendChild(table);
  ui.resultBody.appendChild(scroll);
}

function renderSchema(result) {
  if (!result.fields.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '当前结果没有列结构信息。';
    ui.resultBody.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  table.className = 'data-table schema-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  ['#', '列名', '数据类型'].forEach((name) => {
    const th = document.createElement('th');
    th.textContent = name;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  const tbody = document.createElement('tbody');
  result.fields.forEach((field, index) => {
    const tr = document.createElement('tr');
    [String(index + 1), field.name, field.type].forEach((text) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (text === field.type) td.className = 'type-name';
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.append(thead, tbody);
  ui.resultBody.appendChild(table);
}

/* ---------------- 数据表 ---------------- */

async function refreshTables() {
  if (!state.ready) return;
  try {
    const res = await state.conn.query(
      "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'main' ORDER BY table_name"
    );
    state.tables = res.toArray().map((row) => row.toJSON());
    renderTables();
  } catch (error) {
    console.error('读取数据表失败', error);
  }
}

function renderTables() {
  ui.tableCount.textContent = String(state.tables.length);
  ui.tableTree.replaceChildren();

  if (!state.tables.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '暂无数据表，导入文件或载入示例数据后即可查询。';
    ui.tableTree.appendChild(empty);
    return;
  }

  for (const table of state.tables) {
    const row = document.createElement('div');
    row.className = 'tree-row';

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.textContent = table.table_type === 'VIEW' ? 'V' : 'T';

    const name = document.createElement('button');
    name.className = 'tree-name';
    name.style.cssText = 'border:none;background:none;text-align:left;padding:0;color:inherit;font-size:inherit;cursor:pointer;';
    name.textContent = table.table_name;
    name.title = `预览 ${table.table_name}`;
    name.addEventListener('click', () => {
      ui.sqlEditor.value = `SELECT * FROM ${quoteIdent(table.table_name)} LIMIT 200;`;
      syncEditorState();
      runQuery();
    });

    const tag = document.createElement('span');
    tag.className = 'tree-tag';
    tag.textContent = table.table_type === 'VIEW' ? '视图' : '表';

    const remove = document.createElement('button');
    remove.className = 'tree-action';
    remove.textContent = '×';
    remove.title = `删除 ${table.table_name}`;
    if (state.readOnly) remove.hidden = true;
    remove.addEventListener('click', async () => {
      if (!window.confirm(`确定删除数据表「${table.table_name}」吗？此操作不可撤销。`)) return;
      try {
        await state.conn.query(`DROP TABLE IF EXISTS ${quoteIdent(table.table_name)}`);
        const virtual = state.tableFiles.get(table.table_name);
        if (virtual) {
          await state.db.dropFile(virtual);
          state.tableFiles.delete(table.table_name);
        }
        toast(`已删除 ${table.table_name}`, 'success');
        await refreshTables();
      } catch (error) {
        toast(`删除失败：${error.message}`, 'error');
      }
    });

    row.append(icon, name, tag, remove);
    ui.tableTree.appendChild(row);
  }
}

function syncEditorState() {
  const tab = activeTab();
  if (tab) tab.sql = ui.sqlEditor.value;
  updateLineNumbers();
  updateCursorStatus();
}

/* ---------------- 文件导入 ---------------- */

const SUPPORTED_EXT = new Set(['csv', 'tsv', 'txt', 'json', 'jsonl', 'ndjson', 'parquet', 'pq']);

async function importFiles(fileList) {
  const files = Array.from(fileList);
  if (!files.length) return;
  if (state.readOnly) {
    toast('只读模式下不能导入数据，请先返回内存数据库', 'error');
    return;
  }
  for (const file of files) {
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (!SUPPORTED_EXT.has(ext)) {
      toast(`跳过不支持的文件：${file.name}`, 'error');
      continue;
    }
    try {
      await importOneFile(file, ext);
    } catch (error) {
      toast(`${file.name} 导入失败：${error.message}`, 'error');
    }
  }
  await refreshTables();
}

async function importOneFile(file, ext) {
  state.fileCounter += 1;
  const fileExt = ext === 'pq' ? 'parquet' : ext;
  const virtualName = `local_import_${state.fileCounter}.${fileExt}`;
  const bytes = new Uint8Array(await file.arrayBuffer());
  await state.db.registerFileBuffer(virtualName, bytes);

  let reader;
  if (fileExt === 'parquet') {
    reader = `read_parquet('${virtualName}')`;
  } else if (['json', 'jsonl', 'ndjson'].includes(fileExt)) {
    reader = `read_json_auto('${virtualName}')`;
  } else {
    reader = `read_csv('${virtualName}', auto_detect = true)`;
  }

  const tableName = uniqueTableName(safeFileName(file.name));
  await state.conn.query(`CREATE OR REPLACE TABLE ${quoteIdent(tableName)} AS SELECT * FROM ${reader}`);
  state.tableFiles.set(tableName, virtualName);

  const countRes = await state.conn.query(`SELECT count(*) AS n FROM ${quoteIdent(tableName)}`);
  const rowCount = Number(countRes.toArray()[0].toJSON().n);
  toast(`已导入 ${file.name} → ${tableName}（${rowCount} 行）`, 'success');
}

/* ---------------- 示例与导出 ---------------- */

async function loadDemo() {
  if (!state.ready) {
    toast('DuckDB 引擎尚未就绪', 'error');
    return;
  }
  if (state.readOnly) {
    toast('只读模式下不能创建示例表，请先返回内存数据库', 'error');
    return;
  }
  try {
    await state.conn.query(`
      CREATE OR REPLACE TABLE "示例销售" AS
      SELECT "订单号", "地区", "产品", "销售日期", "单价", "数量", "单价" * "数量" AS "销售额"
      FROM (VALUES
        (1, '华东', '笔记本电脑', DATE '2026-01-05', 6299, 2),
        (2, '华南', '无线鼠标',   DATE '2026-01-08',  199, 5),
        (3, '华北', '显示器',     DATE '2026-01-12', 1699, 3),
        (4, '华东', '机械键盘',   DATE '2026-02-03',  499, 4),
        (5, '西南', '笔记本电脑', DATE '2026-02-11', 6299, 1),
        (6, '华南', '显示器',     DATE '2026-02-19', 1699, 2),
        (7, '华北', '无线鼠标',   DATE '2026-03-02',  199, 8),
        (8, '华中', '机械键盘',   DATE '2026-03-15',  499, 6),
        (9, '华东', '显示器',     DATE '2026-03-21', 1699, 2),
        (10, '西南', '无线鼠标',  DATE '2026-04-04',  199, 7),
        (11, '华中', '笔记本电脑', DATE '2026-04-17', 6299, 1),
        (12, '华北', '机械键盘',  DATE '2026-04-25',  499, 3)
      ) AS t("订单号", "地区", "产品", "销售日期", "单价", "数量")
    `);
    ui.sqlEditor.value = 'SELECT "地区", SUM("销售额") AS "总销售额", COUNT(*) AS "订单数"\nFROM "示例销售"\nGROUP BY "地区"\nORDER BY "总销售额" DESC;';
    syncEditorState();
    await refreshTables();
    await runQuery();
  } catch (error) {
    toast(`示例数据载入失败：${error.message}`, 'error');
  }
}

function insertExample(key) {
  const examples = {
    aggregate: 'SELECT "地区", SUM("销售额") AS "总销售额", COUNT(*) AS "订单数"\nFROM "示例销售"\nGROUP BY "地区"\nORDER BY "总销售额" DESC;',
    series: 'SELECT n, n * n AS "平方", n * n * n AS "立方"\nFROM generate_series(1, 20) AS t(n);',
    window: 'SELECT "产品", "地区", "销售额",\n       RANK() OVER (PARTITION BY "产品" ORDER BY "销售额" DESC) AS "排名"\nFROM "示例销售"\nORDER BY "产品", "排名";',
    preview: state.tables.length
      ? `SELECT * FROM ${quoteIdent(state.tables[0].table_name)} LIMIT 100;`
      : 'SELECT 42 AS "答案";',
  };
  const sql = examples[key];
  if (!sql) return;
  if ((key === 'aggregate' || key === 'window') && !state.tables.some((t) => t.table_name === '示例销售')) {
    toast('已自动载入示例数据表', 'info');
    loadDemo().then(() => {
      ui.sqlEditor.value = sql;
      syncEditorState();
    });
    return;
  }
  ui.sqlEditor.value = sql;
  syncEditorState();
  ui.sqlEditor.focus();
  ui.exampleSelect.value = '';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function exportResult(format) {
  const tab = activeTab();
  if (!tab || !tab.result) {
    toast('请先执行查询，再导出结果', 'error');
    return;
  }
  if (format === 'json') {
    const text = JSON.stringify(tab.result.rows, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
    downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), '查询结果.json');
    const suffix = tab.result.truncated ? '（当前仅导出预览的 1000 行）' : '';
    toast(`JSON 已导出${suffix}`, 'success');
    return;
  }

  const sql = (tab.ranSql || tab.sql).trim().replace(/;\s*$/, '');
  const virtualName = `export_${uid('file')}.${format}`;
  const options = format === 'csv' ? 'FORMAT CSV, HEADER true' : 'FORMAT PARQUET';
  try {
    await state.conn.query(`COPY (${sql}) TO '${virtualName}' (${options})`);
    const buffer = await state.db.copyFileToBuffer(virtualName);
    const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/vnd.apache.parquet';
    downloadBlob(new Blob([buffer], { type: mime }), `查询结果.${format}`);
    await state.db.dropFile(virtualName);
    toast(`${format.toUpperCase()} 已导出`, 'success');
  } catch (error) {
    toast(`导出失败：${error.message}`, 'error');
  }
}

/* ---------------- 历史 ---------------- */

function addHistory(sql) {
  state.history = [sql, ...state.history.filter((item) => item !== sql)].slice(0, 30);
  renderHistory();
}

function renderHistory() {
  ui.historyList.replaceChildren();
  if (!state.history.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '执行过的 SQL 会显示在这里。';
    ui.historyList.appendChild(empty);
    return;
  }
  for (const sql of state.history) {
    const btn = document.createElement('button');
    btn.className = 'history-item';
    btn.textContent = sql.replace(/\s+/g, ' ');
    btn.title = sql;
    btn.addEventListener('click', () => {
      ui.sqlEditor.value = sql;
      syncEditorState();
      ui.sqlEditor.focus();
    });
    ui.historyList.appendChild(btn);
  }
}

/* ---------------- 事件绑定 ---------------- */

function bindEvents() {
  ui.runBtn.addEventListener('click', runQuery);
  $('newTabBtn').addEventListener('click', () => newTab());
  $('clearEditorBtn').addEventListener('click', () => {
    ui.sqlEditor.value = '';
    syncEditorState();
    ui.sqlEditor.focus();
  });
  $('saveSqlBtn').addEventListener('click', () => {
    const sql = ui.sqlEditor.value.trim();
    if (!sql) {
      toast('当前编辑器为空', 'error');
      return;
    }
    downloadBlob(new Blob([sql], { type: 'text/plain;charset=utf-8' }), '查询.sql');
  });

  ui.queryTabs.addEventListener('click', (event) => {
    const closeId = event.target.dataset.close;
    if (closeId) {
      closeTab(closeId);
      return;
    }
    const tabBtn = event.target.closest('.query-tab');
    if (!tabBtn) return;
    const tab = activeTab();
    if (tab) tab.sql = ui.sqlEditor.value;
    state.activeTabId = tabBtn.dataset.id;
    renderTabs();
    syncEditorFromTab();
  });

  ui.sqlEditor.addEventListener('input', () => {
    syncEditorState();
  });
  ui.sqlEditor.addEventListener('scroll', () => {
    ui.lineNumbers.scrollTop = ui.sqlEditor.scrollTop;
  });
  ui.sqlEditor.addEventListener('click', updateCursorStatus);
  ui.sqlEditor.addEventListener('keyup', updateCursorStatus);
  ui.sqlEditor.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      runQuery();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const start = ui.sqlEditor.selectionStart;
      const end = ui.sqlEditor.selectionEnd;
      ui.sqlEditor.setRangeText('  ', start, end, 'end');
      syncEditorState();
    }
  });

  document.querySelectorAll('.result-tab').forEach((btn) => {
    btn.addEventListener('click', () => setResultView(btn.dataset.view));
  });

  $('importBtn').addEventListener('click', () => ui.fileInput.click());
  ui.fileInput.addEventListener('change', () => {
    importFiles(ui.fileInput.files);
    ui.fileInput.value = '';
  });
  $('openDbBtn').addEventListener('click', () => ui.dbFileInput.click());
  ui.dbFileInput.addEventListener('change', () => {
    if (ui.dbFileInput.files?.[0]) openLocalDatabase(ui.dbFileInput.files[0]);
    ui.dbFileInput.value = '';
  });
  $('memoryBtn').addEventListener('click', () => switchToMemory());
  $('demoBtn').addEventListener('click', loadDemo);
  $('clearHistoryBtn').addEventListener('click', () => {
    state.history = [];
    renderHistory();
  });
  ui.exampleSelect.addEventListener('change', () => {
    insertExample(ui.exampleSelect.value);
  });

  $('exportCsvBtn').addEventListener('click', () => exportResult('csv'));
  $('exportJsonBtn').addEventListener('click', () => exportResult('json'));
  $('exportParquetBtn').addEventListener('click', () => exportResult('parquet'));

  $('sidebarToggle').addEventListener('click', () => ui.shell.classList.toggle('sidebar-hidden'));
  $('helpBtn').addEventListener('click', () => ui.helpModal.showModal());
  $('closeHelpBtn').addEventListener('click', () => ui.helpModal.close());
  ui.helpModal.addEventListener('click', (event) => {
    if (event.target === ui.helpModal) ui.helpModal.close();
  });

  let dragDepth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  document.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    ui.dropOverlay.classList.add('show');
  });
  document.addEventListener('dragover', (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  document.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) ui.dropOverlay.classList.remove('show');
  });
  document.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    ui.dropOverlay.classList.remove('show');
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    const dbFile = files.find((file) => /\.(duckdb|db)$/i.test(file.name));
    if (dbFile) openLocalDatabase(dbFile);
    else importFiles(files);
  });
}

/* ---------------- 引擎管理 ---------------- */

async function createEngine({ dbPath = null, readOnly = false } = {}) {
  const bundles = {
    base: {
      mainModule: absolute('vendor/duckdb-base.wasm'),
      mainWorker: absolute('vendor/duckdb-browser-base.worker.js'),
    },
  };
  const bundle = await duckdb.selectBundle(bundles);
  const worker = new Worker(bundle.mainWorker);
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);

  const config = { query: { castDecimalToDouble: true } };
  if (dbPath) {
    config.path = dbPath;
    config.accessMode = readOnly ? duckdb.DuckDBAccessMode.READ_ONLY : duckdb.DuckDBAccessMode.READ_WRITE;
  }
  await db.open(config);
  const conn = await db.connect();
  const versionRes = await conn.query('SELECT version() AS version');
  return { db, conn, worker, version: versionRes.toArray()[0].toJSON().version };
}

async function shutdownEngine() {
  try { if (state.conn) await state.conn.close(); } catch { /* 忽略关闭异常 */ }
  try { if (state.db) await state.db.terminate(); } catch { /* 忽略终止异常 */ }
  try { if (state.worker) state.worker.terminate(); } catch { /* 忽略终止异常 */ }
  state.conn = null;
  state.db = null;
  state.worker = null;
  state.ready = false;
}

function applyModeUI() {
  ui.engineChip.classList.add('ready');
  ui.engineChip.classList.toggle('readonly', state.readOnly);
  ui.engineText.textContent = state.readOnly ? `只读 · ${state.databaseLabel}` : '引擎已就绪';
  ui.engineStatus.textContent = `引擎：DuckDB ${state.version}${state.readOnly ? ' · 只读' : ''}`;
  $('importBtn').disabled = state.readOnly;
  $('demoBtn').disabled = state.readOnly;
  $('memoryBtn').hidden = !state.readOnly;
  renderTables();
}

async function attachEngine(engine, label, readOnly, starterSql) {
  state.db = engine.db;
  state.conn = engine.conn;
  state.worker = engine.worker;
  state.version = engine.version;
  state.ready = true;
  state.readOnly = readOnly;
  state.databaseLabel = label;
  state.tableFiles.clear();
  ui.sqlEditor.value = starterSql;
  syncEditorState();
  applyModeUI();
  await refreshTables();
  await runQuery();
}

async function removeOPFSFile(name) {
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('local_dbs');
    await dir.removeEntry(name);
  } catch { /* 文件不存在时忽略 */ }
}

async function switchToMemory({ silent = false } = {}) {
  await shutdownEngine();
  if (state.opfsFile) {
    await removeOPFSFile(state.opfsFile);
    state.opfsFile = null;
  }
  try {
    const engine = await createEngine();
    await attachEngine(
      engine,
      '内存数据库',
      false,
      '-- 当前为内存数据库，关闭页面后数据会清空\nSELECT 42 AS "答案";'
    );
    if (!silent) toast('已返回内存数据库', 'success');
  } catch (error) {
    ui.engineChip.classList.remove('ready');
    ui.engineChip.classList.add('error');
    ui.engineText.textContent = '引擎启动失败';
    ui.engineStatus.textContent = '引擎：启动失败';
    toast(`引擎启动失败：${error.message}`, 'error');
  }
}

async function openLocalDatabase(file) {
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (!['duckdb', 'db'].includes(ext)) {
    toast('请选择 .duckdb 或 .db 文件', 'error');
    return;
  }
  if (!navigator.storage?.getDirectory) {
    toast('当前浏览器不支持 OPFS，请使用 Chrome / Edge 并通过本地服务打开本页面', 'error');
    return;
  }
  if (state.tables.length && !window.confirm('打开本地数据库会关闭当前数据库。请先导出需要保留的数据，确定继续吗？')) {
    return;
  }

  const fileName = `local_db_${Date.now()}.duckdb`;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('local_dbs', { create: true });
    const handle = await dir.getFileHandle(fileName, { create: true });
    const writable = await handle.createWritable();
    await writable.write(await file.arrayBuffer());
    await writable.close();

    await shutdownEngine();
    const engine = await createEngine({
      dbPath: `opfs://local_dbs/${fileName}`,
      readOnly: true,
    });
    state.opfsFile = fileName;
    await attachEngine(
      engine,
      file.name,
      true,
      "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'main' ORDER BY table_name;"
    );
    toast(`已打开 ${file.name}（只读）`, 'success');
  } catch (error) {
    console.error('打开本地 DuckDB 文件失败', error);
    await removeOPFSFile(fileName);
    toast(`打开失败：${error.message}`, 'error');
    if (!state.ready) await switchToMemory({ silent: true });
  }
}

/* ---------------- 启动 ---------------- */

async function init() {
  bindEvents();
  newTab('-- DuckDB 本地工作台已就绪\n-- 试试点击左侧「载入示例数据」，或直接输入 SQL\nSELECT 42 AS "答案";');
  await switchToMemory({ silent: true });
}

init();
