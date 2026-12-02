(function () {
  "use strict";

  const HEADER = ["业务单号", "类型", "金额"];
  const STATUSES = Object.freeze({
    matched: "一致", amount: "金额不符", only_left: "仅系统",
    only_right: "仅渠道", duplicate: "重复键", invalid: "无效记录",
  });
  const MAX_FILE_BYTES = 4 * 1024 * 1024;
  const MAX_RECORDS = 20000;
  const MAX_FIELD_CHARACTERS = 131072;
  const REPORT_KEYS = ["key", "kind", "left", "right", "left_lines", "right_lines", "note"];
  const REVIEW_KEYS = ["reviewer", "reason", "conclusion", "version", "created_at"];
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const gb18030 = new TextDecoder("gb18030", { fatal: true, ignoreBOM: true });

  // Keep legacy CPython GB18030 mappings where the browser would decode a different key.
  const legacyTwoByte = new Map([
    [0xa3a0, 0xe5e5], [0xa6d9, 0xe78d], [0xa6da, 0xe78e], [0xa6db, 0xe78f],
    [0xa6dc, 0xe790], [0xa6dd, 0xe791], [0xa6de, 0xe792], [0xa6df, 0xe793],
    [0xa6ec, 0xe794], [0xa6ed, 0xe795], [0xa6f3, 0xe796], [0xa8bc, 0xe7c7],
    [0xfe59, 0xe81e], [0xfe61, 0xe826], [0xfe66, 0xe82b], [0xfe67, 0xe82c],
    [0xfe6d, 0xe832], [0xfe7e, 0xe843], [0xfe90, 0xe854], [0xfea0, 0xe864],
  ]);

  // Python str.strip and JavaScript trim differ on a few Unicode characters.
  const pythonSpace = /[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;
  const validKind = kind => kind === "收款" || kind === "退款";
  const groupKey = (key, kind) => JSON.stringify([key, kind]);

  function strip(value) {
    let start = 0;
    let end = value.length;
    while (start < end && pythonSpace.test(value[start])) start += 1;
    while (end > start && pythonSpace.test(value[end - 1])) end -= 1;
    return value.slice(start, end);
  }

  function decodeGb18030(data) {
    const chunks = [];
    let start = 0;
    let index = 0;
    while (index < data.length) {
      const first = data[index];
      if (first < 0x80) {
        index += 1;
        continue;
      }
      if (first < 0x81 || first > 0xfe) throw new TypeError("Invalid GB18030 lead byte");
      const second = data[index + 1];
      let width = 2;
      let replacement;
      if (second >= 0x30 && second <= 0x39) {
        const third = data[index + 2];
        const fourth = data[index + 3];
        if (!(third >= 0x81 && third <= 0xfe && fourth >= 0x30 && fourth <= 0x39)) {
          throw new TypeError("Invalid GB18030 four-byte sequence");
        }
        width = 4;
        if (first === 0x81 && second === 0x35 && third === 0xf4 && fourth === 0x37) replacement = 0x1e3f;
      } else {
        if (!(second >= 0x40 && second <= 0xfe && second !== 0x7f)) throw new TypeError("Invalid GB18030 trail byte");
        replacement = legacyTwoByte.get((first << 8) | second);
      }
      if (replacement !== undefined) {
        chunks.push(gb18030.decode(data.subarray(start, index)), String.fromCodePoint(replacement));
        start = index + width;
      }
      index += width;
    }
    chunks.push(gb18030.decode(data.subarray(start)));
    return chunks.join("");
  }

  function decode(data, source) {
    if (!(data instanceof Uint8Array)) throw new Error(`${source}文件必须以字节形式提交。`);
    if (data.length > MAX_FILE_BYTES) throw new Error(`${source}文件超过 4 MiB，请分批导入。`);
    if (data.includes(0)) throw new Error(`${source}文件含空字符，请另存为 UTF-8 或 GB18030 的 CSV。`);
    try {
      return utf8.decode(data);
    } catch {
      const startsWithBom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
      if (!startsWithBom) {
        try {
          return decodeGb18030(data);
        } catch {
          // Report both decoders' failure with the source label below.
        }
      }
    }
    throw new Error(`${source}文件编码无效，请另存为 UTF-8 或 GB18030。`);
  }

  function newlineCount(value) {
    let count = 0;
    for (const _ of value.matchAll(/\r\n|\r|\n/g)) count += 1;
    return count;
  }

  function oversizedFieldLine(value, line) {
    if (value.length <= MAX_FIELD_CHARACTERS) return 0;
    let cursor = 0;
    for (let i = 0; i < MAX_FIELD_CHARACTERS && cursor < value.length; i += 1) {
      cursor += value.codePointAt(cursor) > 0xffff ? 2 : 1;
    }
    if (cursor >= value.length) return 0;
    // If the first excess character is LF in CRLF, the reader is still on that line.
    const end = value[cursor] === "\n" && value[cursor - 1] === "\r" ? cursor - 1 : cursor;
    return line + newlineCount(value.slice(0, end));
  }

  function* csvRecords(text, source) {
    let index = 0;
    let line = 1;
    const unquoted = /[^,"\r\n]*/y;
    while (index < text.length) {
      const startLine = line;
      const columns = [];
      let oversizedLine = 0;
      if (text[index] !== "\n" && text[index] !== "\r") {
        while (true) {
          const fieldLine = line;
          let value;
          if (text[index] === '"') {
            const first = index + 1;
            let quote = text.indexOf('"', first);
            while (quote !== -1 && text[quote + 1] === '"') quote = text.indexOf('"', quote + 2);
            if (quote === -1) throw new Error(`${source}第 ${fieldLine} 行 CSV 引号格式错误。`);
            value = text.slice(first, quote).replaceAll('""', '"');
            line += newlineCount(value);
            index = quote + 1;
          } else {
            unquoted.lastIndex = index;
            value = unquoted.exec(text)[0];
            index = unquoted.lastIndex;
          }
          const delimiter = text[index];
          if (delimiter !== undefined && delimiter !== "," && delimiter !== "\r" && delimiter !== "\n") {
            throw new Error(`${source}第 ${fieldLine} 行 CSV 引号格式错误。`);
          }
          columns.push(value);
          if (!oversizedLine) oversizedLine = oversizedFieldLine(value, fieldLine);
          if (delimiter !== ",") break;
          index += 1;
        }
      }
      yield { line: startLine, columns, oversizedLine };
      if (index < text.length) {
        index += text[index] === "\r" && text[index + 1] === "\n" ? 2 : 1;
        line += 1;
      }
    }
  }

  function normalizeAmount(raw) {
    if (!/^[0-9]+(?:\.[0-9]{1,2})?$/u.test(raw)) return "";
    const [whole, cents = ""] = raw.split(".");
    return `${whole.replace(/^0+/, "") || "0"}.${cents.padEnd(2, "0")}`;
  }

  function explainInvalidAmount(raw) {
    const prefix = raw.match(/^.{0,40}/su)[0];
    return `金额「${prefix}${prefix.length < raw.length ? "…" : ""}」须为非负十进制数，最多两位小数`;
  }

  function readRecords(data, source) {
    const text = decode(data, source);
    if (!strip(text)) throw new Error(`${source}文件为空，缺少表头。`);
    const records = [];
    let header = true;
    let firstError = "";
    // A broken quote anywhere takes precedence over row validation in engine.py.
    const checkQuotes = text.includes('"');
    for (const { line, columns, oversizedLine } of csvRecords(text, source)) {
      if (!firstError && oversizedLine) {
        firstError = `${source}第 ${oversizedLine} 行附近 CSV 无法解析，检查引号、字段长度和文件完整性。`;
      }
      if (header && !firstError) {
        if (columns.length !== HEADER.length || columns.some((name, index) => strip(name) !== HEADER[index])) {
          firstError = `${source}表头必须为 业务单号,类型,金额。`;
        }
        header = false;
        if (!firstError) continue;
      }
      if (!firstError && records.length === MAX_RECORDS) firstError = `${source}超过 ${MAX_RECORDS} 条记录，请分批导入。`;
      if (firstError) {
        if (!checkQuotes) break;
        continue;
      }
      const [key, kind, raw] = [strip(columns[0] ?? ""), strip(columns[1] ?? ""), strip(columns[2] ?? "")];
      const amount = normalizeAmount(raw);
      const errors = [];
      if (columns.length !== 3) errors.push(`应有 3 列，实际 ${columns.length} 列`);
      if (!key) errors.push("业务单号为空");
      if (!validKind(kind)) errors.push("类型须为收款或退款");
      if (!amount) errors.push(explainInvalidAmount(raw));
      records.push({ line, key, kind, amount, error: errors.join("，"), values: columns });
    }
    if (firstError) throw new Error(firstError);
    return records;
  }

  function sourceOf(record) {
    return { line: record.line, values: record.values };
  }

  function makeRow(status, key, kind, left, right, note) {
    const amount = records => records.length === 1 ? records[0].amount : "";
    const lines = records => records.map(record => record.line).join(", ");
    const row = {
      status, key, kind, left: amount(left), right: amount(right),
      left_lines: lines(left), right_lines: lines(right), note,
    };
    if (status !== "matched") row.sources = { left: left.map(sourceOf), right: right.map(sourceOf) };
    return row;
  }

  function compareGroup({ key, kind, left, right }) {
    if (left.length > 1 || right.length > 1) {
      return makeRow("duplicate", key, kind, left, right, `系统 ${left.length} 行、渠道 ${right.length} 行，请按原始行号逐笔核查。`);
    }
    // Invalid evidence already gets its own row. No match or omission can also be inferred.
    if (left[0]?.error || right[0]?.error) return null;
    if (!left.length) return makeRow("only_right", key, kind, left, right, "系统订单中未找到此业务单号和类型。");
    if (!right.length) return makeRow("only_left", key, kind, left, right, "渠道账单中未找到此业务单号和类型。");
    if (left[0].amount !== right[0].amount) {
      return makeRow("amount", key, kind, left, right, "同一业务单号和类型的两侧金额不同。");
    }
    return makeRow("matched", key, kind, left, right, "");
  }

  function attachInvalidCounterpart(row, groups) {
    const group = groups.get(groupKey(row.key, row.kind));
    if (!group || group.left.length > 1 || group.right.length > 1) return;
    for (const side of ["left", "right"]) {
      const [record] = group[side];
      if (!record) continue;
      row[side] = record.amount;
      row[`${side}_lines`] = String(record.line);
      row.sources[side] = [sourceOf(record)];
    }
  }

  function reconcile(leftBytes, rightBytes) {
    const left = readRecords(leftBytes, "系统订单");
    const right = readRecords(rightBytes, "渠道账单");
    const groups = new Map();
    const rows = [];
    for (const [side, name, records] of [["left", "系统订单", left], ["right", "渠道账单", right]]) {
      for (const record of records) {
        const { key, kind, line, error } = record;
        if (key && validKind(kind)) {
          const identity = groupKey(key, kind);
          if (!groups.has(identity)) groups.set(identity, { key, kind, left: [], right: [] });
          groups.get(identity)[side].push(record);
        }
        if (error) {
          rows.push(makeRow("invalid", key, kind, side === "left" ? [record] : [],
            side === "right" ? [record] : [], `${name}第 ${line} 行：${error}`));
        }
      }
    }
    for (const row of rows) attachInvalidCounterpart(row, groups);
    for (const group of groups.values()) {
      const row = compareGroup(group);
      if (row) rows.push(row);
    }
    const counts = Object.fromEntries(Object.keys(STATUSES).map(status => [status, 0]));
    for (const row of rows) counts[row.status] += 1;
    return { counts, rows, left_count: left.length, right_count: right.length };
  }

  function safeCell(value) {
    const text = value === null ? "None" : typeof value === "boolean" ? (value ? "True" : "False") : String(value);
    if (/^[=+@\-＝＋－＠]/u.test(strip(text)) || /^[\t\r\n]/u.test(text)) return `'${text}`;
    return text;
  }

  function csvLine(cells) {
    return cells.map(cell => /[",\r\n]/u.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell).join(",");
  }

  function exportCsv(result, includeReviews = true) {
    const headings = ["比对结果", "业务单号", "类型", "系统金额", "渠道金额", "系统行号", "渠道行号", "核查说明"];
    if (includeReviews) headings.push("复核状态", "复核人（手填）", "差异原因", "处理结论", "修订版本", "记录时间（UTC）");
    const lines = [csvLine(headings)];
    for (const row of result.rows) {
      const cells = [STATUSES[row.status], ...REPORT_KEYS.map(key => safeCell(row[key]))];
      if (includeReviews) {
        const review = row.review ?? {};
        const reviewState = Object.keys(review).length ? "已复核" : row.status === "matched" ? "无需复核" : "待复核";
        cells.push(reviewState, ...REVIEW_KEYS.map(key => safeCell(Object.hasOwn(review, key) ? review[key] : "")));
      }
      lines.push(csvLine(cells));
    }
    return `\ufeff${lines.join("\r\n")}\r\n`;
  }

  globalThis.LedgerEngine = Object.freeze({ reconcile, exportCsv, MAX_FILE_BYTES, MAX_RECORDS, STATUSES });
})();
