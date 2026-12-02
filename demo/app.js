(() => {
  'use strict';

  const element = id => document.getElementById(id);
  const write = (id, text) => { element(id).textContent = text; };
  const show = (id, visible) => { element(id).hidden = !visible; };
  const node = (tag, content, className) => {
    const result = document.createElement(tag);
    if (content !== undefined) result.textContent = content;
    if (className) result.className = className;
    return result;
  };

  const engine = globalThis.LedgerEngine;
  const sample = globalThis.LedgerSample;
  if (!engine || !sample) {
    write('startup', '核对组件加载失败，请刷新页面后重试。');
    return;
  }

  const order = ['amount', 'only_left', 'only_right', 'duplicate', 'invalid', 'matched'];
  const reviewFields = ['reviewer', 'reason', 'conclusion'];
  const fileFields = ['left-file', 'right-file'];
  const pageSize = 15;
  const sourcePageSize = 12;
  const sampleStorageKey = 'ledger.demo.sample-reviews.v1';
  const input = element('input-area');
  const replaceDialog = element('replace-dialog');
  const counts = new Intl.NumberFormat('zh-CN');
  const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
  let batch = null;
  let nextBatch = null;
  let reading = false;
  let saving = false;
  let sampleStorageAvailable = true;
  let filter = 'differences';
  let page = 0;
  let selected = -1;
  let sourceLimits = { left: sourcePageSize, right: sourcePageSize };

  function status(id, message = '') {
    write(id, message);
    show(id, Boolean(message));
  }

  function readSampleReviews() {
    let raw;
    try {
      raw = localStorage.getItem(sampleStorageKey);
      sampleStorageAvailable = true;
    } catch {
      sampleStorageAvailable = false;
      return null;
    }
    if (!raw) return new Map();
    try {
      const entries = Object.entries(JSON.parse(raw));
      return new Map(entries.filter(([, history]) => Array.isArray(history) && history.every(review =>
        review && Number.isInteger(review.version) && review.version > 0 && Number.isFinite(Date.parse(review.created_at)) &&
        reviewFields.every(field => typeof review[field] === 'string'))));
    } catch {
      return new Map();
    }
  }

  function writeSampleReviews(reviews) {
    try {
      localStorage.setItem(sampleStorageKey, JSON.stringify(Object.fromEntries(reviews)));
      sampleStorageAvailable = true;
    } catch {
      sampleStorageAvailable = false;
    }
    return sampleStorageAvailable;
  }

  function rowId(record, index, owner = batch) {
    if (owner.source === 'files') return index;
    return JSON.stringify([record.status, record.key, record.kind, record.left, record.right, record.left_lines, record.right_lines, record.note]);
  }

  function historyFor(record, index) {
    return batch.reviews.get(rowId(record, index)) || [];
  }

  function setReading(active) {
    reading = active;
    element('files-form').setAttribute('aria-busy', String(active));
    for (const id of [...fileFields, 'run-reconcile', 'load-sample']) element(id).disabled = active;
  }

  function newBatch(source, result, names, bytes = null) {
    const rows = order.flatMap(type => result.rows.flatMap((row, index) => row.status === type ? [index] : []));
    return { source, result, names, bytes, rows, reviews: source === 'sample' ? readSampleReviews() || new Map() : new Map(), drafts: new Map() };
  }

  function activate(next, focus = true) {
    batch = next;
    filter = 'differences';
    page = 0;
    selected = -1;
    element('record-query').value = '';
    const { left_count: left, right_count: right } = batch.result;
    const sizes = `系统 ${counts.format(left)} 行 / 渠道 ${counts.format(right)} 行`;
    write('intake-summary', `${batch.source === 'sample' ? '样例账单' : '自带账单'} · ${sizes}`);
    write('batch-label', `${batch.names.join('  /  ')} · ${sizes}`);
    input.open = false;
    if (batch.source === 'sample') element('files-form').reset();
    status('input-error');
    status('work-status');
    show('import-guide', false);
    show('results', true);
    renderBatch(true);
    if (focus) element('results-heading').focus();
  }

  function offerBatch(next, focus = true) {
    if (batch?.source === 'files' && (batch.reviews.size || batch.drafts.size)) {
      nextBatch = next;
      replaceDialog.returnValue = '';
      replaceDialog.showModal();
      return;
    }
    activate(next, focus);
  }

  function runSample(focus) {
    if (reading) return;
    try {
      if (batch?.source === 'sample') {
        activate(batch, focus);
        return;
      }
      const encoder = new TextEncoder();
      const result = engine.reconcile(encoder.encode(sample.left), encoder.encode(sample.right));
      offerBatch(newBatch('sample', result, ['系统订单样例', '渠道账单样例']), focus);
    } catch (error) {
      status('input-error', error.message);
    }
  }

  function sameBytes(a, b) {
    return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
  }

  async function runFiles(event) {
    event.preventDefault();
    if (reading) return;
    status('input-error');
    status('work-status');
    const files = fileFields.map(id => element(id).files[0]);
    const labels = ['系统订单', '渠道账单'];
    const missing = files.findIndex(file => !file);
    if (missing !== -1) {
      status('input-error', `请选择${labels[missing]} CSV 文件。`);
      element(fileFields[missing]).focus();
      return;
    }
    const large = files.findIndex(file => file.size > engine.MAX_FILE_BYTES);
    if (large !== -1) {
      status('input-error', `${labels[large]}文件超过 4 MiB，请分批导入。`);
      element(fileFields[large]).focus();
      return;
    }
    setReading(true);
    try {
      const buffers = await Promise.all(files.map(file => file.arrayBuffer()));
      const bytes = buffers.map(buffer => new Uint8Array(buffer));
      const names = files.map(file => file.name);
      if (batch?.source === 'files' && bytes.every((file, i) => sameBytes(file, batch.bytes[i]))) {
        batch.names = names;
        activate(batch);
        status('work-status', '已打开同一批账单，保留已有的复核和草稿。');
        return;
      }
      const result = engine.reconcile(...bytes);
      offerBatch(newBatch('files', result, names, bytes));
    } catch (error) {
      status('input-error', error.message || '无法读取选中的 CSV 文件，请重新选择。');
    } finally {
      setReading(false);
    }
  }

  function category(type) {
    const badge = node('span', engine.STATUSES[type], 'category');
    badge.dataset.category = type;
    return badge;
  }

  function tableRow(index) {
    const record = batch.result.rows[index];
    const row = node('tr');
    if (index === selected) row.dataset.selected = '';
    const id = node('button', record.key || '单号为空', 'record-button');
    id.type = 'button';
    id.setAttribute('aria-controls', 'record-detail');
    id.setAttribute('aria-pressed', String(index === selected));
    id.dataset.recordKey = record.key;
    id.dataset.recordIndex = String(index);
    const key = node('td');
    key.append(id, node('small', record.kind || '类型为空', 'row-kind'));
    const type = node('td');
    type.append(category(record.status));
    const reviewed = historyFor(record, index).length > 0;
    const state = node('td', record.status === 'matched' ? '—' : reviewed ? '已复核' : '待复核', `review-column review-state${reviewed ? ' done' : ''}`);
    row.append(key, type, node('td', record.left || '—', 'amount-column'), node('td', record.right || '—', 'amount-column'), state);
    return row;
  }

  function filteredRows() {
    const query = element('record-query').value.trim().toLocaleLowerCase();
    return batch.rows.filter(index => {
      const row = batch.result.rows[index];
      if (query && !row.key.toLocaleLowerCase().includes(query)) return false;
      if (filter === 'differences') return row.status !== 'matched';
      if (filter === 'reviewed') return historyFor(row, index).length > 0;
      return row.status === filter;
    });
  }

  function renderBatch(forceDetails = false) {
    const actual = batch.result.counts;
    const differences = batch.result.rows.length - actual.matched;
    const reviewed = batch.rows.filter(index => historyFor(batch.result.rows[index], index).length > 0).length;
    write('matched-count', counts.format(actual.matched));
    write('pending-count', counts.format(differences - reviewed));
    write('reviewed-count', counts.format(reviewed));
    const groupSizes = { ...actual, differences, reviewed };
    for (const button of element('status-filters').querySelectorAll('button')) {
      const type = button.dataset.statusFilter;
      button.setAttribute('aria-pressed', String(type === filter));
      button.querySelector('span').textContent = counts.format(groupSizes[type]);
    }
    const indices = filteredRows();
    const lastPage = Math.max(0, Math.ceil(indices.length / pageSize) - 1);
    page = Math.min(page, lastPage);
    const start = page * pageSize;
    const shown = indices.slice(start, start + pageSize);
    const previous = selected;
    if (!shown.includes(selected)) selected = shown[0] ?? -1;
    element('records-body').replaceChildren(...shown.map(tableRow));
    status('empty-results', shown.length ? '' : element('record-query').value.trim() ? '没有符合筛选条件的业务单号。' : '当前分类没有记录。');
    write('list-range', indices.length ? `显示第 ${counts.format(start + 1)}–${counts.format(start + shown.length)} 项，共 ${counts.format(indices.length)} 项` : '显示 0 项');
    show('pagination', lastPage > 0);
    element('previous-page').disabled = page === 0;
    element('next-page').disabled = page === lastPage;
    if (forceDetails || selected !== previous) renderDetail(selected !== previous || forceDetails);
  }

  function exactDifference(left, right) {
    const value = BigInt(left.replace('.', '')) - BigInt(right.replace('.', ''));
    const absolute = (value < 0n ? -value : value).toString().padStart(3, '0');
    return `${value < 0n ? '−' : ''}${absolute.slice(0, -2)}.${absolute.slice(-2)}`;
  }

  function sourceRow(row) {
    const line = node('div', undefined, 'source-line');
    const fields = node('dl');
    const labels = ['业务单号', '类型', '金额'];
    const size = Math.max(labels.length, Math.min(12, row.values.length));
    for (let i = 0; i < size; i += 1) {
      const field = node('div');
      const displayed = row.values[i];
      const value = node('dd', displayed === undefined ? '（缺列）' : displayed || '（空值）');
      if (!displayed) value.dataset.missing = '';
      field.append(node('dt', labels[i] || `第 ${i + 1} 列`), value);
      fields.append(field);
    }
    line.append(node('b', `第 ${row.line} 行`), fields);
    if (row.values.length > size) line.append(node('p', `后续 ${counts.format(row.values.length - size)} 列可在原始 CSV 查看。`));
    return line;
  }

  function renderSource(record, side) {
    const parent = element(`source-${side}`).querySelector('.source-content');
    const source = record.sources?.[side] || [];
    if (!source.length) {
      const positions = record[`${side}_lines`];
      parent.replaceChildren(node('p', positions ? `第 ${positions} 行，金额核对一致。` : '该侧无对应记录。'));
      return;
    }
    const limit = sourceLimits[side];
    parent.replaceChildren(...source.slice(0, limit).map(sourceRow));
    if (source.length > limit) {
      const more = node('button', `再显示 ${Math.min(sourcePageSize, source.length - limit)} 行`, 'link');
      more.type = 'button';
      more.addEventListener('click', () => {
        sourceLimits[side] += sourcePageSize;
        renderSource(record, side);
        const next = parent.querySelector('button') || parent.children[limit];
        if (next instanceof HTMLDivElement) next.tabIndex = -1;
        next?.focus();
      });
      parent.append(more);
    }
  }

  function showHistory(history) {
    show('review-history', history.length > 0);
    write('history-count', history.length ? `(${history.length})` : '');
    const rows = history.slice().reverse().map(review => {
      const item = node('li');
      const time = node('time', dates.format(new Date(review.created_at)));
      time.dateTime = review.created_at;
      item.append(node('strong', `第 ${review.version} 版 · ${review.reviewer}`), time, node('p', review.reason), node('p', review.conclusion));
      return item;
    });
    element('history-list').replaceChildren(...rows);
  }

  function renderDetail(reset = true) {
    show('record-detail', selected !== -1);
    if (selected === -1) return;
    const record = batch.result.rows[selected];
    const history = historyFor(record, selected);
    write('detail-heading', record.key || '单号为空');
    element('detail-status').dataset.category = record.status;
    write('detail-status', engine.STATUSES[record.status]);
    status('detail-note', record.note);
    write('amount-left', record.left || '—');
    write('amount-right', record.right || '—');
    const compare = Boolean(record.left && record.right && record.status === 'amount');
    show('amount-delta-group', compare);
    element('amount-summary').classList.toggle('no-delta', !compare);
    if (compare) write('amount-delta', exactDifference(record.left, record.right));
    if (reset) {
      sourceLimits = { left: sourcePageSize, right: sourcePageSize };
      element('review-history').open = false;
      status('review-feedback');
    }
    for (const side of ['left', 'right']) renderSource(record, side);
    show('review-form', record.status !== 'matched');
    const values = batch.drafts.get(rowId(record, selected)) || history.at(-1) || {};
    for (const field of reviewFields) element(field).value = values[field] || '';
    write('review-help', batch.source === 'sample' && sampleStorageAvailable ? '样例的复核记录保存在当前浏览器。' : '此页保留复核记录，关闭前可导出。');
    write('save-review', history.length ? '追加复核版本' : '保存复核');
    showHistory(history);
  }

  function selectRecord(index) {
    selected = index;
    for (const button of element('records-body').querySelectorAll('button')) {
      const active = Number(button.dataset.recordIndex) === index;
      button.setAttribute('aria-pressed', String(active));
      button.closest('tr').toggleAttribute('data-selected', active);
    }
    renderDetail();
    element('detail-heading').focus();
  }

  function valuesFromForm() {
    return Object.fromEntries(reviewFields.map(field => [field, element(field).value]));
  }

  function sameReview(a, b) {
    return Boolean(a && b) && reviewFields.every(field => a[field] === b[field]);
  }

  function flagReview(message, warning = false) {
    element('review-feedback').toggleAttribute('data-warning', warning);
    status('review-feedback', message);
  }

  async function serializeSample(operation) {
    if (!navigator.locks?.request) return operation();
    let started = false;
    try {
      return await navigator.locks.request(sampleStorageKey, () => {
        started = true;
        return operation();
      });
    } catch (error) {
      if (!started) return operation();
      throw error;
    }
  }

  async function saveReview(event) {
    event.preventDefault();
    if (saving || selected === -1) return;
    const index = selected;
    const owner = batch;
    const record = owner.result.rows[index];
    if (record.status === 'matched') return;
    const values = valuesFromForm();
    for (const field of reviewFields) {
      values[field] = values[field].trim();
      if (!values[field]) {
        flagReview('请填写复核人、差异原因和处理结论。', true);
        element(field).focus();
        return;
      }
    }
    const id = rowId(record, index, owner);
    saving = true;
    for (const field of [...reviewFields, 'save-review']) element(field).disabled = true;
    function append() {
      if (owner.source === 'sample' && sampleStorageAvailable) owner.reviews = readSampleReviews() || owner.reviews;
      const revisions = owner.reviews.get(id) || [];
      const latest = revisions.at(-1);
      if (sameReview(latest, values)) {
        owner.drafts.delete(id);
        return { unchanged: true };
      }
      const revision = { ...values, version: (latest?.version || 0) + 1, created_at: new Date().toISOString() };
      owner.reviews.set(id, [...revisions, revision]);
      owner.drafts.delete(id);
      const stored = owner.source !== 'sample' || writeSampleReviews(owner.reviews);
      return { revision, stored };
    }
    try {
      const saved = owner.source === 'sample' ? await serializeSample(append) : append();
      if (batch !== owner) return;
      renderBatch();
      if (selected !== index) return;
      renderDetail(false);
      if (saved.unchanged) {
        flagReview('复核内容没有变化，已保留原版本。');
      } else {
        flagReview(saved.stored ? `已保存第 ${saved.revision.version} 版复核。` : '浏览器存储不可用，本次复核保留在此页，请导出。', !saved.stored);
      }
    } catch {
      flagReview('本次复核未保存，请重试。', true);
    } finally {
      saving = false;
      for (const field of [...reviewFields, 'save-review']) element(field).disabled = false;
    }
  }

  function download(contents, filename) {
    const blob = new Blob([contents], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
  }

  element('load-sample').addEventListener('click', () => runSample(true));
  element('files-form').addEventListener('submit', runFiles);
  for (const field of fileFields) element(field).addEventListener('change', () => status('input-error'));
  element('download-template').addEventListener('click', () => download('\uFEFF业务单号,类型,金额\r\n000001,收款,128.00\r\n', '合账-导入模板.csv'));
  replaceDialog.addEventListener('close', () => {
    const pending = nextBatch;
    nextBatch = null;
    if (replaceDialog.returnValue === 'replace' && pending) activate(pending);
  });
  element('status-filters').addEventListener('click', event => {
    const button = event.target.closest('[data-status-filter]');
    if (!button) return;
    filter = button.dataset.statusFilter;
    page = 0;
    renderBatch();
  });
  element('record-query').addEventListener('input', () => { page = 0; renderBatch(); });
  element('previous-page').addEventListener('click', () => { page -= 1; renderBatch(); });
  element('next-page').addEventListener('click', () => { page += 1; renderBatch(); });
  element('records-body').addEventListener('click', event => {
    const button = event.target.closest('[data-record-index]');
    if (button) selectRecord(Number(button.dataset.recordIndex));
  });
  element('review-form').addEventListener('submit', saveReview);
  element('review-form').addEventListener('input', () => {
    const record = batch.result.rows[selected];
    const id = rowId(record, selected);
    const values = valuesFromForm();
    const latest = historyFor(record, selected).at(-1);
    if (sameReview(latest, values) || (!latest && !Object.values(values).some(Boolean))) batch.drafts.delete(id);
    else batch.drafts.set(id, values);
    status('review-feedback');
  });
  element('export-report').addEventListener('click', () => {
    const rows = batch.result.rows.map((record, index) => {
      const review = historyFor(record, index).at(-1);
      return review ? { ...record, review } : record;
    });
    download(engine.exportCsv({ ...batch.result, rows }, true), '合账-核对报告.csv');
    status('work-status', '已生成报告，包含原始行号和当前复核结论。');
  });
  window.addEventListener('storage', event => {
    if (event.key !== sampleStorageKey || batch?.source !== 'sample') return;
    batch.reviews = readSampleReviews() || batch.reviews;
    renderBatch();
    renderDetail(false);
  });

  show('startup', false);
  show('interactive', true);
  element('interactive').inert = false;
  if (new URLSearchParams(location.search).get('sample') === '1') runSample(false);
})();
