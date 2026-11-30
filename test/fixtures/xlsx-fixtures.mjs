import { deflateRawSync } from 'node:zlib';

const docRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkgRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const escapeXml = value => String(value).replace(/[<>&"']/g, character =>
  ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character]);

function fixtureCrc(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function makeFixtureZip(entries, { storage = 'deflate', descriptor = false } = {}) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [path, content] of entries) {
    const name = Buffer.from(path);
    const bytes = Buffer.from(content);
    const compressed = storage === 'store' ? bytes : deflateRawSync(bytes);
    const method = storage === 'store' ? 0 : 8;
    const flags = descriptor ? 0x0808 : 0x0800;
    const crc = fixtureCrc(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(bytes.length, 22);
    }
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
    if (descriptor) {
      const tail = Buffer.alloc(16);
      tail.writeUInt32LE(0x08074b50);
      tail.writeUInt32LE(crc, 4);
      tail.writeUInt32LE(compressed.length, 8);
      tail.writeUInt32LE(bytes.length, 12);
      locals.push(tail);
      offset += tail.length;
    }
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function columnName(column) {
  let output = '';
  for (let rest = column + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    output = String.fromCharCode(65 + (rest - 1) % 26) + output;
  }
  return output;
}

function worksheet(rows) {
  const rowXml = rows.map((source, index) => {
    const row = Array.isArray(source) ? { line: index + 1, cells: source } : source;
    const cells = row.cells.map((cell, column) => {
      if (cell == null) return '';
      const ref = `${columnName(column)}${row.line}`;
      if (typeof cell === 'string') return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(cell)}</t></is></c>`;
      const style = cell.style === undefined ? '' : ` s="${cell.style}"`;
      const formula = cell.formula === undefined ? '' : `<f>${escapeXml(cell.formula)}</f>`;
      return `<c r="${ref}" t="${cell.type ?? 'n'}"${style}>${formula}<v>${escapeXml(cell.value ?? '')}</v></c>`;
    }).join('');
    return `<row r="${row.line}">${cells}</row>`;
  }).join('');
  return `<worksheet xmlns="${main}"><sheetData>${rowXml}</sheetData></worksheet>`;
}

// All data here is synthesized. It has never been exported by a payment provider.
export function makeSyntheticXlsx(sheets, options = {}) {
  const overrides = sheets.map((_, index) =>
    `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${mime}.worksheet+xml"/>`).join('');
  const sheetXml = sheets.map(({ name, hidden }, index) =>
    `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"${hidden ? ' state="hidden"' : ''}/>`).join('');
  const links = sheets.map((_, index) =>
    `<Relationship Id="rId${index + 1}" Type="${docRel}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('');
  const entries = new Map([
    ['[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>${overrides}</Types>`],
    ['_rels/.rels', `<Relationships xmlns="${pkgRel}"><Relationship Id="document" Type="${docRel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<workbook xmlns="${main}" xmlns:r="${docRel}"><workbookPr date1904="${options.date1904 ? '1' : '0'}"/><sheets>${sheetXml}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<Relationships xmlns="${pkgRel}">${links}${options.sharedStrings === undefined ? '' : `<Relationship Id="strings" Type="${docRel}/sharedStrings" Target="/xl/sharedStrings.xml"/>`}${options.stylesXml === undefined ? '' : `<Relationship Id="styles" Type="${docRel}/styles" Target="styles.xml"/>`}</Relationships>`],
  ]);
  sheets.forEach(({ rows }, index) => entries.set(`xl/worksheets/sheet${index + 1}.xml`, worksheet(rows)));
  if (options.sharedStrings !== undefined) {
    const all = options.sharedStrings.map(value => typeof value === 'string' ? `<si><t>${escapeXml(value)}</t></si>` : value.xml).join('');
    entries.set('xl/sharedStrings.xml', `<sst xmlns="${main}">${all}</sst>`);
  }
  if (options.stylesXml !== undefined) entries.set('xl/styles.xml', `<styleSheet xmlns="${main}">${options.stylesXml}</styleSheet>`);
  for (const [name, content] of options.parts ?? []) entries.set(name, content);
  return makeFixtureZip([...entries], options);
}
