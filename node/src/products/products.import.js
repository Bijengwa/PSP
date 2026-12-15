const multer = require('multer');
const { unzipSync, zipSync, strToU8, strFromU8 } = require('fflate');
const { httpError } = require('../auth/auth.middleware');

// Product import from an Excel (.xlsx) file. The file is checked before any of it
// is read, because an .xlsx is a zip archive that anyone can build by hand:
//   - at most 2 MB uploaded, one file, held in memory and never written to disk;
//   - it must start with the zip signature, so other file types are refused;
//   - the zip may hold at most 200 entries and 20 MB once unpacked, and no entry
//     may unpack to more than 200 times its packed size (zip bombs);
//   - macro workbooks (vbaProject.bin), external links, embedded objects and
//     entry names that climb out of the archive (..) are refused;
//   - only cell values are read: formulas are never evaluated (their saved
//     result is used), and nothing in the file is ever run.
// The rows are then validated like a product typed in the office form.

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 200;
const MAX_UNPACKED_BYTES = 20 * 1024 * 1024;
const MAX_RATIO = 200;
const MAX_ROWS = 500;
const MAX_CELL_CHARS = 10000;

// Column order of the template. `key` is the product field the column fills.
const COLUMNS = [
  { header: 'Name', key: 'name', width: 34, required: true },
  { header: 'Category', key: 'category', width: 22, required: true },
  { header: 'SKU', key: 'sku', width: 18 },
  { header: 'Brand', key: 'brand', width: 18 },
  { header: 'Country of origin', key: 'countryOfOrigin', width: 18 },
  { header: 'Price (TZS)', key: 'priceTzs', width: 16 },
  { header: 'Request quotation', key: 'requestQuotation', width: 18 },
  { header: 'Cost price (TZS)', key: 'costPriceTzs', width: 16 },
  { header: 'Quantity in stock', key: 'quantityInStock', width: 17 },
  { header: 'Low stock alert', key: 'lowStockAt', width: 16 },
  { header: 'Description', key: 'description', width: 50 },
  { header: 'Specifications', key: 'specs', width: 50 },
];

const normalizeHeader = (text) => String(text).toLowerCase().replace(/[^a-z]/g, '');
const HEADER_KEYS = new Map(COLUMNS.map((column) => [normalizeHeader(column.header), column.key]));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0 },
});

// Express middleware: reads the `file` field and turns multer's errors into API errors.
function readSpreadsheet(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return next(httpError(400, 'The file must be 2 MB or smaller.', 'FILE_TOO_LARGE'));
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return next(httpError(400, 'Send one Excel file.', 'TOO_MANY_FILES'));
    }
    return next(httpError(400, 'The upload could not be read.', 'BAD_UPLOAD'));
  });
}

const notExcel = () => httpError(400, 'Choose an Excel file (.xlsx) made from the PSP template.', 'BAD_FILE_TYPE');
const unsafe = () => httpError(400, 'This file was refused for safety. Save the template again in Excel and retry.', 'UNSAFE_FILE');

const BLOCKED_ENTRY = /(^|\/)(vbaProject\.bin|vbaData\.xml)$|^xl\/(externalLinks|embeddings|activeX|ctrlProps)\//i;

// Opens the zip, applying the limits above. Returns { name: Uint8Array } for the
// parts the reader needs; nothing else is unpacked.
function openWorkbook(buffer) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    throw notExcel();
  }
  let entries = 0;
  let total = 0;
  let refused = null;
  let files;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter(file) {
        entries += 1;
        total += file.originalSize;
        if (entries > MAX_ENTRIES || total > MAX_UNPACKED_BYTES) refused = refused || unsafe();
        if (file.size > 0 && file.originalSize / file.size > MAX_RATIO && file.originalSize > 1024 * 1024) {
          refused = refused || unsafe();
        }
        if (file.name.includes('..') || file.name.startsWith('/') || file.name.includes('\\') || BLOCKED_ENTRY.test(file.name)) {
          refused = refused || unsafe();
        }
        if (refused) return false;
        return file.name === 'xl/workbook.xml' || file.name === 'xl/_rels/workbook.xml.rels' ||
          file.name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(file.name);
      },
    });
  } catch (err) {
    throw notExcel();
  }
  if (refused) throw refused;
  if (!files['xl/workbook.xml']) throw notExcel();
  let unpacked = 0;
  for (const data of Object.values(files)) unpacked += data.length;
  if (unpacked > MAX_UNPACKED_BYTES) throw unsafe(); // sizes in the zip header can lie
  return files;
}

function decodeXml(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, code) => {
    const lower = code.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const point = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
  });
}

const attr = (attrs, name) => {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return match ? decodeXml(match[1]) : null;
};

// The text of every <t> inside a string item (plain or rich text), joined.
function textOf(xml) {
  let text = '';
  for (const match of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)) text += decodeXml(match[1] || '');
  return text;
}

function columnIndex(ref) {
  const letters = /^([A-Z]+)/.exec(ref || '');
  if (!letters) return -1;
  let index = 0;
  for (const char of letters[1]) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

// The sheet named "Products", or else the first sheet in the workbook.
function productSheetPath(files) {
  const workbook = strFromU8(files['xl/workbook.xml']);
  const sheets = [...workbook.matchAll(/<sheet\b([^>]*)\/?>/g)].map((m) => ({ name: attr(m[1], 'name'), rid: attr(m[1], 'r:id') }));
  if (sheets.length === 0) throw notExcel();
  const chosen = sheets.find((s) => (s.name || '').trim().toLowerCase() === 'products') || sheets[0];
  const rels = files['xl/_rels/workbook.xml.rels'] ? strFromU8(files['xl/_rels/workbook.xml.rels']) : '';
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    if (attr(m[1], 'Id') === chosen.rid) {
      const target = (attr(m[1], 'Target') || '').replace(/^\/?xl\//, '').replace(/^\//, '');
      const path = `xl/${target}`;
      if (files[path]) return path;
    }
  }
  if (files['xl/worksheets/sheet1.xml']) return 'xl/worksheets/sheet1.xml';
  throw notExcel();
}

// Reads the product sheet into rows of trimmed strings (empty cells are '').
function readRows(files) {
  const shared = files['xl/sharedStrings.xml']
    ? [...strFromU8(files['xl/sharedStrings.xml']).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]))
    : [];
  const sheet = strFromU8(files[productSheetPath(files)]);
  const rows = [];
  for (const rowMatch of sheet.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNumber = Number(attr(rowMatch[1], 'r')) || rows.length + 1;
    const cells = [];
    for (const cell of (rowMatch[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1];
      const inner = cell[2] || '';
      const index = columnIndex(attr(attrs, 'r'));
      if (index < 0 || index > 50) continue;
      const type = attr(attrs, 't');
      const raw = /<v>([\s\S]*?)<\/v>/.exec(inner);
      let value = '';
      if (type === 's') value = raw ? shared[Number(raw[1])] ?? '' : '';
      else if (type === 'inlineStr') value = textOf(inner);
      else if (type === 'b') value = raw && raw[1] === '1' ? 'Yes' : 'No';
      else if (type === 'e') value = '';
      else value = raw ? decodeXml(raw[1]) : '';
      cells[index] = String(value).slice(0, MAX_CELL_CHARS).trim();
    }
    rows.push({ rowNumber, cells });
    if (rows.length > MAX_ROWS + 50) break;
  }
  return rows;
}

const YES = new Set(['yes', 'y', 'ndiyo', 'true', '1']);
const NO = new Set(['no', 'n', 'hapana', 'false', '0', '']);

// "Weight: 2 kg; Power: 220 V" -> [{ label, value }]. Returns null when a part has no colon.
function parseSpecs(text) {
  if (!text) return [];
  const specs = [];
  for (const part of text.split(/[;\n]/)) {
    const piece = part.trim();
    if (!piece) continue;
    const colon = piece.indexOf(':');
    if (colon < 1) return null;
    specs.push({ label: piece.slice(0, colon).trim(), value: piece.slice(colon + 1).trim() });
  }
  return specs;
}

// Turns the uploaded file into product inputs. Returns { rows: [{ rowNumber, input, fields }] }
// where `fields` holds messages for problems the sheet itself shows (unknown category,
// bad Yes/No). Throws a 400 when the file is not a usable PSP template.
function readImportFile(buffer, categories) {
  const allRows = readRows(openWorkbook(buffer));
  const headerRow = allRows.find((row) => row.cells.some((cell) => cell));
  if (!headerRow) throw httpError(400, 'The file is empty. Fill in the template and try again.', 'EMPTY_FILE');

  const keyAt = headerRow.cells.map((cell) => HEADER_KEYS.get(normalizeHeader(cell || '')) || null);
  const missing = COLUMNS.filter((c) => c.required && !keyAt.includes(c.key)).map((c) => c.header);
  if (missing.length) {
    throw httpError(400, `The file has no ${missing.join(' or ')} column. Use the PSP template.`, 'BAD_TEMPLATE');
  }

  const byName = new Map(categories.map((c) => [c.name.trim().toLowerCase(), c.id]));
  const dataRows = allRows.filter((row) => row.rowNumber > headerRow.rowNumber && row.cells.some((cell) => cell));
  if (dataRows.length === 0) throw httpError(400, 'The file has no products. Add at least one row under the headings.', 'EMPTY_FILE');
  if (dataRows.length > MAX_ROWS) throw httpError(400, `Import at most ${MAX_ROWS} products at a time.`, 'TOO_MANY_ROWS');

  return {
    rows: dataRows.map(({ rowNumber, cells }) => {
      const raw = {};
      keyAt.forEach((key, index) => {
        if (key) raw[key] = cells[index] ?? '';
      });
      const fields = {};
      const input = {
        name: raw.name ?? '',
        sku: raw.sku ?? '',
        brand: raw.brand ?? '',
        countryOfOrigin: raw.countryOfOrigin ?? '',
        description: raw.description ?? '',
        priceTzs: raw.priceTzs ?? '',
        costPriceTzs: raw.costPriceTzs ?? '',
        quantityInStock: raw.quantityInStock === undefined || raw.quantityInStock === '' ? '0' : raw.quantityInStock,
        lowStockAt: raw.lowStockAt === undefined || raw.lowStockAt === '' ? '3' : raw.lowStockAt,
      };

      const categoryId = byName.get(String(raw.category || '').trim().toLowerCase());
      if (categoryId) input.categoryId = categoryId;
      else fields.categoryId = raw.category ? `"${String(raw.category).slice(0, 60)}" is not a PSP category.` : 'Choose a category.';

      const quote = String(raw.requestQuotation ?? '').trim().toLowerCase();
      if (YES.has(quote)) input.requestQuotation = true;
      else if (NO.has(quote)) input.requestQuotation = false;
      else fields.requestQuotation = 'Write Yes or No.';

      const specs = parseSpecs(raw.specs || '');
      if (specs === null) fields.specs = 'Write each specification as "Name: value", separated by semicolons.';
      else input.specs = specs;

      return { rowNumber, input, fields };
    }),
  };
}

// ---------- Template (.xlsx built by hand: no third-party writer) ----------

const escapeXml = (text) =>
  String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const columnLetter = (index) => {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
};

function cellXml(ref, value, style = 0) {
  const s = style ? ` s="${style}"` : '';
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') return `<c r="${ref}"${s}><v>${value}</v></c>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}

function sheetXml(rows, { widths = [], validations = '', freeze = false, headerStyle = 0 } = {}) {
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const pane = freeze
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '';
  const body = rows
    .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cellXml(`${columnLetter(c)}${r + 1}`, v, r === 0 ? headerStyle : 0)).join('')}</row>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${pane}${cols}<sheetData>${body}</sheetData>${validations}</worksheet>`;
}

// The import template: a Products sheet (headings, optional example rows, drop-down
// lists for Category and Yes/No), a Categories sheet and short instructions.
function buildTemplate(categories, products = []) {
  const lastRow = MAX_ROWS + 1;
  const catCol = columnLetter(COLUMNS.findIndex((c) => c.key === 'category'));
  const quoteCol = columnLetter(COLUMNS.findIndex((c) => c.key === 'requestQuotation'));
  const validations = `<dataValidations count="2"><dataValidation type="list" allowBlank="1" showErrorMessage="1" errorTitle="Category" error="Choose a category from the list." sqref="${catCol}2:${catCol}${lastRow}"><formula1>Categories!$A$2:$A$${categories.length + 1}</formula1></dataValidation><dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${quoteCol}2:${quoteCol}${lastRow}"><formula1>"Yes,No"</formula1></dataValidation></dataValidations>`;

  const productRows = [
    COLUMNS.map((c) => (c.required ? `${c.header} *` : c.header)),
    ...products.map((p) => COLUMNS.map((c) => p[c.key] ?? '')),
  ];
  const help = [
    ['How to fill the PSP product import file'],
    ['1. One product per row on the Products sheet. Do not change the headings.'],
    ['2. Name and Category are required. Pick the category from the drop-down list.'],
    ['3. Price (TZS) is a whole number, like 1250000. Leave it empty only when Request quotation is Yes.'],
    ['4. SKU can be left empty: PSP makes one. An SKU already in PSP is refused.'],
    ['5. Specifications: "Name: value" pairs separated by semicolons, like Weight: 4 kg; Power: 220 V.'],
    ['6. Quantity in stock is 0 if empty; Low stock alert is 3 if empty.'],
    ['7. Imported products are saved as drafts. Add photos in PSP, then publish each product.'],
    ['8. If any row has a mistake, nothing is saved and PSP lists the rows to fix.'],
    [`9. At most ${MAX_ROWS} products per file, and the file must be 2 MB or smaller.`],
  ];

  const files = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Products" sheetId="1" r:id="rId1"/><sheet name="Categories" sheetId="2" r:id="rId2"/><sheet name="How to fill" sheetId="3" r:id="rId3"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F5C8C"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    'xl/worksheets/sheet1.xml': sheetXml(productRows, {
      widths: COLUMNS.map((c) => c.width),
      validations,
      freeze: true,
      headerStyle: 1,
    }),
    'xl/worksheets/sheet2.xml': sheetXml([['Category'], ...categories.map((c) => [c.name])], { widths: [28], headerStyle: 1 }),
    'xl/worksheets/sheet3.xml': sheetXml(help, { widths: [110], headerStyle: 1 }),
  };
  const zipped = {};
  for (const [name, text] of Object.entries(files)) zipped[name] = strToU8(text);
  return Buffer.from(zipSync(zipped, { level: 6 }));
}

module.exports = {
  COLUMNS,
  MAX_ROWS,
  MAX_UPLOAD_BYTES,
  readSpreadsheet,
  readImportFile,
  buildTemplate,
  parseSpecs,
};
