const { zipSync, strToU8 } = require('fflate');
const { buildTemplate, readImportFile, parseSpecs, MAX_ROWS } = require('./products.import');

const CATEGORIES = [
  { id: 1, name: 'Imaging' },
  { id: 8, name: 'Dental' },
];

const codeOf = (fn) => {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
};

// A minimal workbook with one sheet holding the given rows as inline strings.
function workbook(rows, extra = {}) {
  const cell = (value, r, c) =>
    `<c r="${String.fromCharCode(65 + c)}${r}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const sheet = `<worksheet><sheetData>${rows
    .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r + 1, c)).join('')}</row>`)
    .join('')}</sheetData></worksheet>`;
  return Buffer.from(
    zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8(
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      'xl/worksheets/sheet1.xml': strToU8(sheet),
      ...extra,
    }),
  );
}

describe('product import file', () => {
  test('the template reads back: categories by name, Yes/No, specifications', () => {
    const file = buildTemplate(CATEGORIES, [
      { name: 'Ultrasound & Doppler', category: 'imaging', priceTzs: 12500000, requestQuotation: 'No', specs: 'Power: 220 V; Weight: 4 kg' },
      { name: 'Dental chair', category: 'Dental', requestQuotation: 'Yes', quantityInStock: 2 },
    ]);
    const { rows } = readImportFile(file, CATEGORIES);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      rowNumber: 2,
      fields: {},
      input: {
        name: 'Ultrasound & Doppler',
        categoryId: 1,
        priceTzs: '12500000',
        requestQuotation: false,
        specs: [
          { label: 'Power', value: '220 V' },
          { label: 'Weight', value: '4 kg' },
        ],
        quantityInStock: '0',
        lowStockAt: '3',
      },
    });
    expect(rows[1].input).toMatchObject({ categoryId: 8, requestQuotation: true, quantityInStock: '2' });
  });

  test('unknown category and a bad Yes/No are row problems, not crashes', () => {
    const file = buildTemplate(CATEGORIES, [{ name: 'X', category: 'Toys', requestQuotation: 'Maybe' }]);
    const [row] = readImportFile(file, CATEGORIES).rows;
    expect(row.fields.categoryId).toMatch(/not a PSP category/);
    expect(row.fields.requestQuotation).toBe('Write Yes or No.');
  });

  test('refuses files that are not zip workbooks', () => {
    expect(codeOf(() => readImportFile(Buffer.from('name,category\nA,Imaging'), CATEGORIES))).toBe('BAD_FILE_TYPE');
    expect(codeOf(() => readImportFile(Buffer.from('%PDF-1.7 ...'), CATEGORIES))).toBe('BAD_FILE_TYPE');
    expect(codeOf(() => readImportFile(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), CATEGORIES))).toBe('BAD_FILE_TYPE');
  });

  test('refuses macro workbooks, external links and paths that climb out', () => {
    const rows = [['Name', 'Category']];
    expect(codeOf(() => readImportFile(workbook(rows, { 'xl/vbaProject.bin': strToU8('macro') }), CATEGORIES))).toBe('UNSAFE_FILE');
    expect(codeOf(() => readImportFile(workbook(rows, { 'xl/externalLinks/externalLink1.xml': strToU8('<x/>') }), CATEGORIES))).toBe('UNSAFE_FILE');
    expect(codeOf(() => readImportFile(workbook(rows, { '../evil.txt': strToU8('x') }), CATEGORIES))).toBe('UNSAFE_FILE');
  });

  test('refuses a zip bomb before unpacking it', () => {
    const bomb = workbook([['Name', 'Category']], { 'xl/media/big.bin': new Uint8Array(25 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(200 * 1024);
    expect(codeOf(() => readImportFile(bomb, CATEGORIES))).toBe('UNSAFE_FILE');
  });

  test('needs the Name and Category columns and at least one product', () => {
    expect(codeOf(() => readImportFile(workbook([['Title', 'Price']]), CATEGORIES))).toBe('BAD_TEMPLATE');
    expect(codeOf(() => readImportFile(workbook([['Name', 'Category']]), CATEGORIES))).toBe('EMPTY_FILE');
    expect(codeOf(() => readImportFile(workbook([]), CATEGORIES))).toBe('EMPTY_FILE');
  });

  test(`at most ${MAX_ROWS} products per file`, () => {
    const rows = [['Name', 'Category'], ...Array.from({ length: MAX_ROWS + 1 }, (_, i) => [`P${i}`, 'Imaging'])];
    expect(codeOf(() => readImportFile(workbook(rows), CATEGORIES))).toBe('TOO_MANY_ROWS');
  });

  test('formulas are never run: only text is read, entities are decoded once', () => {
    const [row] = readImportFile(workbook([['Name', 'Category'], ['=HYPERLINK(&quot;x&quot;) &amp;lt;b&amp;gt;', 'Imaging']]), CATEGORIES).rows;
    expect(row.input.name).toBe('=HYPERLINK("x") &lt;b&gt;');
  });

  test('specifications need "Name: value" pairs', () => {
    expect(parseSpecs('')).toEqual([]);
    expect(parseSpecs('Power: 220 V;\nWeight: 4 kg')).toEqual([
      { label: 'Power', value: '220 V' },
      { label: 'Weight', value: '4 kg' },
    ]);
    expect(parseSpecs('just text')).toBeNull();
  });
});
