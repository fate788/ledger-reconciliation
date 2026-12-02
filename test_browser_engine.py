"""Compare the browser CSV engine with the Python source of record."""

import base64
import csv
import io
import json
import random
from pathlib import Path
import shutil
import subprocess
import unittest

import engine


ROOT = Path(__file__).resolve().parent
NODE = shutil.which("node")
RUNNER = r"""
require('./demo/engine.js');
const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const results = cases.map(({left, right, review}) => {
  try {
    const result = LedgerEngine.reconcile(Buffer.from(left, 'base64'), Buffer.from(right, 'base64'));
    if (review) result.rows.find(row => row.status !== 'matched').review = review;
    return {
      result,
      report: Buffer.from(LedgerEngine.exportCsv(result)).toString('base64'),
      plain: Buffer.from(LedgerEngine.exportCsv(result, false)).toString('base64'),
    };
  } catch (error) {
    return {error: error.message};
  }
});
process.stdout.write(JSON.stringify(results));
"""


def statement(*records, encoding="utf-8", newline="\r\n"):
    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator=newline)
    writer.writerow(engine.HEADER)
    writer.writerows(records)
    return output.getvalue().encode(encoding)


def encode(raw):
    return base64.b64encode(raw).decode("ascii")


@unittest.skipUnless(NODE, "Node.js is required for the browser engine comparison")
class BrowserEngineParityTests(unittest.TestCase):
    def compare(self, cases):
        request = [dict(left=encode(left), right=encode(right), review=review) for _, left, right, review in cases]
        output = subprocess.run([NODE, "-e", RUNNER], cwd=ROOT, input=json.dumps(request),
                                encoding="utf-8", check=True, capture_output=True, timeout=35)
        results = json.loads(output.stdout)
        for (label, left, right, review), actual in zip(cases, results, strict=True):
            with self.subTest(label=label):
                try:
                    expected = engine.reconcile(left, right)
                except ValueError as error:
                    self.assertEqual(actual, {"error": str(error)})
                    continue
                if review:
                    next(row for row in expected["rows"] if row["status"] != "matched")["review"] = review
                self.assertNotIn("error", actual)
                self.assertEqual(actual["result"], expected)
                self.assertEqual(base64.b64decode(actual["report"]), engine.export_csv(expected, include_reviews=True))
                self.assertEqual(base64.b64decode(actual["plain"]), engine.export_csv(expected))

    def test_existing_sample_review_and_report(self):
        samples = ROOT / "samples"
        review = dict(reviewer=" 陈,明", reason='  =HYPERLINK("local")', conclusion="核对第 4 行\n保留差额",
                      version=2, created_at="2026-12-02T09:15:00.000Z")
        self.compare([("readme sample", (samples / "left.csv").read_bytes(), (samples / "right.csv").read_bytes(), review)])

    def test_encodings_exact_amounts_duplicates_and_invalid_counterpart(self):
        left = statement(("0001", "收款", "00001.2"), ("0001", "退款", "1.2"), ("1", "收款", "0.07"),
                         ("🚲\ue5e5\ue7c7ḿ", "收款", "123456789123456789123456789.99"),
                         ("重复", "收款", "1.1"), ("重复", "收款", "错误"), ("无效", "退款", "1e2"),
                         ("\u0085=1", "退款", "1.2"), ("单号", "收款", "0", "多余"),
                         ("坏金额", "收款", "🚲" * 41), ("\ufeff001", "收款", "8"), encoding="utf-8-sig")
        right = statement(("0001", "收款", "1.20"), ("1", "收款", "0.07"),
                          ("🚲\ue5e5\ue7c7ḿ", "收款", "123456789123456789123456789.98"),
                          ("无效", "退款", "1.2"), ("重复", "收款", "1.1"),
                          ("仅渠道", "退款", "1.10"), encoding="gb18030")
        mapped = "\ue5e5\ue78d\ue78e\ue78f\ue790\ue791\ue792\ue793\ue794\ue795\ue796\ue7c7\ue81e\ue826\ue82b\ue82c\ue832\ue843\ue854\ue864ḿ"
        self.compare([("different encodings", left, right, None),
                      ("GB18030 legacy mappings", statement((mapped, "收款", "1")),
                       statement((mapped, "收款", "1"), encoding="gb18030"), None)])

    def test_csv_quotes_blank_and_physical_lines(self):
        header = ",".join(engine.HEADER)
        left = (header + '\r\n"餐厅,""A""\r\n记录\n补充\r末尾",收款,10\r\n\r\nB,退款,5\nC,收款,\r\nD,收款,3,').encode()
        right = statement(('餐厅,"A"\r\n记录\n补充\r末尾', "收款", "9"), ("B", "退款", "5.00"), newline="\n")
        self.compare([("mixed newline conventions", left, right, None), ("header only", statement(), statement(), None),
                      ("quoted header and Python-only whitespace", '"业务单号","\u0085类型","金额\u001c"\r'.encode(), statement(), None),
                      ("empty quoted field", (header + '\n""').encode(), right, None)])

    def test_file_errors_and_limits(self):
        header = ",".join(engine.HEADER).encode() + b"\n"
        too_many_rows = header + b"\n" * (engine.MAX_RECORDS + 1)
        cases = [
            ("missing header", b" \r\n"), ("invalid header", b"wrong,header\n"), ("BOM then invalid UTF-8", b"\xef\xbb\xbf\xff"),
            ("invalid GB18030 lead", header + b"\x80"), ("embedded NUL", header + b"\x00x"),
            ("unclosed quoted field", header + b'"abc\nmore'), ("bare quote", header + b'bad"word,x,3'),
            ("trailing quoted content", header + b'"bad"word,x,3'), ("quote precedence", b'bad-header\n"bad"word,x,3'),
            ("record cap", too_many_rows), ("file cap", b"x" * (engine.MAX_FILE_BYTES + 1)),
            ("field cap", header + b"a" * (csv.field_size_limit() + 1)),
            ("quoted multiline field cap", header + b'"\r\n' + b"a" * (csv.field_size_limit() - 1) + b'",x,3'),
        ]
        self.compare([(label, statement(), content, None) for label, content in cases])

    def test_seeded_csv_combinations(self):
        rng = random.Random(8421)
        header = ",".join(engine.HEADER) + "\n"
        alphabet = ['"', ',', '\r', '\n', "A", "🚲", "0", " "]
        cases = []
        for number in range(180):
            tail = "".join(rng.choices(alphabet, k=rng.randrange(0, 30)))
            cases.append((f"CSV bytes {number}", (header + tail).encode(), statement(), None))
        self.compare(cases)


if __name__ == "__main__":
    unittest.main()
