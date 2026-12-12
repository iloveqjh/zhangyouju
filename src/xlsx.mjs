const MiB = 1024 * 1024;
const maxInput = 4 * MiB;
const maxPart = 8 * MiB;
const maxExpanded = 24 * MiB;
const maxEntries = 256;
const maxSheets = 16;
const maxRows = 5_500;
const maxColumns = 128;
const maxCells = 180_000;
const maxCellText = 32_767;
const maxSheetRow = 1_048_576;
const contentTypesPart = '[Content_Types].xml';
const relationshipNamespaces = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
];
const workbookType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const badZip = 'XLSX 压缩包不完整或结构无效，请重新导出。';
const badXml = 'XLSX 工作簿中的 XML 结构无效，请重新导出。';

function requireThat(condition, message = badZip) {
  if (!condition) throw new Error(message);
}

const textDecoder = new TextDecoder('utf-8', { fatal: true });

function decodeUtf8(bytes, message) {
  try {
    return textDecoder.decode(bytes);
  } catch {
    throw new Error(message);
  }
}

function verifyPartPath(path) {
  requireThat(path && !/[\\\x00-\x1f\x7f]/u.test(path)
    && !path.replace(/\/$/, '').split('/').some(part => !part || part === '.' || part === '..'), badZip);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let index = 0; index < 8; index += 1) {
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return crc;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function openZip(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  requireThat(data.byteLength <= maxInput, 'XLSX 文件超过 4 MiB，请分批导出账单。');
  if (data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0) {
    throw new Error('无法读取加密工作簿或旧版 XLS。请先解密，再另存为 XLSX 或导出 CSV。');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  requireThat(data.length >= 22 && u32(0) === 0x04034b50, '请选择已解压的 XLSX 工作簿。');
  let end = data.length - 22;
  const earliest = Math.max(0, end - 65_535);
  while (end >= earliest && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== data.length)) end -= 1;
  requireThat(end >= earliest);
  const count = u16(end + 10);
  const centralStart = u32(end + 16);
  requireThat(u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === count
    && centralStart + u32(end + 12) === end, '不支持分卷或 ZIP64 工作簿。');
  requireThat(count > 0 && count <= maxEntries, 'XLSX 包含的文件数异常，请重新导出。');
  const entries = new Map();
  let cursor = centralStart;
  let totalSize = 0;
  for (let i = 0; i < count; i += 1) {
    requireThat(cursor + 46 <= end && u32(cursor) === 0x02014b50 && u16(cursor + 34) === 0);
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const crc = u32(cursor + 16);
    const compressedSize = u32(cursor + 20);
    const size = u32(cursor + 24);
    const pathLength = u16(cursor + 28);
    const start = u32(cursor + 42);
    const next = cursor + 46 + pathLength + u16(cursor + 30) + u16(cursor + 32);
    requireThat(next <= end && pathLength > 0 && pathLength <= 1024);
    requireThat(!(flags & 0x2041), '工作簿受密码保护，请先解密再导入。');
    requireThat(!(flags & ~0x080e) && (method === 0 || method === 8), 'XLSX 使用了暂不支持的压缩方式。');
    const path = decodeUtf8(data.subarray(cursor + 46, cursor + 46 + pathLength), badZip);
    verifyPartPath(path);
    requireThat(!entries.has(path));
    requireThat(!/(?:^|\/)(?:vbaProject(?:Signature)?\.bin|macrosheets)(?:\/|$)/i.test(path),
      '不支持含宏的工作簿，请另存为无宏 XLSX 或 CSV。');
    totalSize += size;
    requireThat(size <= maxPart && totalSize <= maxExpanded, 'XLSX 解压后超过大小限制，请分批导出。');
    requireThat(start + 30 <= centralStart && u32(start) === 0x04034b50
      && u16(start + 6) === flags && u16(start + 8) === method);
    const localNameLength = u16(start + 26);
    const payloadStart = start + 30 + localNameLength + u16(start + 28);
    let payloadEnd = payloadStart + compressedSize;
    requireThat(payloadEnd <= centralStart && localNameLength === pathLength);
    requireThat(decodeUtf8(data.subarray(start + 30, start + 30 + localNameLength), badZip) === path);
    if (flags & 8) {
      if (payloadEnd + 16 <= centralStart && u32(payloadEnd) === 0x08074b50
        && u32(payloadEnd + 4) === crc && u32(payloadEnd + 8) === compressedSize
        && u32(payloadEnd + 12) === size) {
        payloadEnd += 16;
      } else {
        requireThat(payloadEnd + 12 <= centralStart && u32(payloadEnd) === crc
          && u32(payloadEnd + 4) === compressedSize && u32(payloadEnd + 8) === size);
        payloadEnd += 12;
      }
    } else {
      requireThat(u32(start + 14) === crc && u32(start + 18) === compressedSize && u32(start + 22) === size);
    }
    requireThat(method !== 0 || compressedSize === size);
    entries.set(path, { start, payloadEnd, method, size, crc, payload: data.subarray(payloadStart, payloadStart + compressedSize) });
    cursor = next;
  }
  requireThat(cursor === end);
  let previousEnd = 0;
  for (const entry of [...entries.values()].sort((a, b) => a.start - b.start)) {
    requireThat(entry.start >= previousEnd);
    previousEnd = entry.payloadEnd;
  }
  return entries;
}

async function inflate(entry) {
  if (entry.method === 0) return entry.payload;
  let decoder;
  try {
    decoder = new DecompressionStream('deflate-raw');
  } catch {
    throw new Error('当前浏览器无法解压 XLSX，请更新浏览器或先将账单导出为 CSV。');
  }
  let compressedOffset = 0;
  const compressed = new ReadableStream({
    pull(controller) {
      if (compressedOffset === entry.payload.length) {
        controller.close();
        return;
      }
      const portion = entry.payload.subarray(compressedOffset, compressedOffset + 4096);
      compressedOffset += portion.length;
      controller.enqueue(portion);
    },
  });
  const reader = compressed.pipeThrough(decoder).getReader();
  const expanded = new Uint8Array(entry.size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      requireThat(offset + value.length <= expanded.length);
      expanded.set(value, offset);
      offset += value.length;
    }
    requireThat(offset === expanded.length);
    return expanded;
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error(badZip);
  } finally {
    reader.releaseLock();
  }
}

async function xmlPart(entries, path) {
  const entry = entries.get(path);
  requireThat(entry, 'XLSX 缺少必需的工作簿组件，请重新导出。');
  const bytes = await inflate(entry);
  requireThat(crc32(bytes) === entry.crc);
  let xml;
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error(badXml);
  }
  requireThat(!/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(xml), badXml);
  return xml;
}

const xmlEntities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
const localName = (name = '') => name.slice(name.lastIndexOf(':') + 1);

function decodeEntities(value) {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:(amp|lt|gt|apos|quot|#x[\da-fA-F]{1,6}|#\d{1,7});)?/g, (_, name) => {
    requireThat(name, 'XLSX 包含不受支持的 XML 实体。');
    if (Object.hasOwn(xmlEntities, name)) return xmlEntities[name];
    const code = name.startsWith('#x') ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    requireThat(code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff), badXml);
    return String.fromCodePoint(code);
  });
}

function walkXml(xml, expectedRoot, { start, end, characters } = {}) {
  const stack = [];
  const namePattern = /[A-Za-z_][\w.:-]*/y;
  const attribute = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const endOfStart = /\s*(\/?)>/y;
  let cursor = 0;
  let foundRoot = false;
  while (cursor < xml.length) {
    if (xml[cursor] !== '<') {
      const next = xml.indexOf('<', cursor);
      const value = xml.slice(cursor, next < 0 ? xml.length : next);
      if (!stack.length) requireThat(!value.trim(), badXml);
      else if (characters) characters(value, false, stack);
      cursor = next < 0 ? xml.length : next;
      continue;
    }
    const special = xml.startsWith('<!--', cursor) ? ['-->', 4]
      : xml.startsWith('<?', cursor) ? ['?>', 2]
        : xml.startsWith('<![CDATA[', cursor) ? [']]>', 9] : null;
    if (special) {
      const next = xml.indexOf(special[0], cursor + special[1]);
      requireThat(next >= 0 && (special[1] !== 9 || stack.length), badXml);
      if (special[1] === 9 && characters) characters(xml.slice(cursor + 9, next), true, stack);
      cursor = next + special[0].length;
      continue;
    }
    requireThat(!xml.startsWith('<!', cursor), 'XLSX 中的 DTD 和自定义实体不受支持。');
    const closing = xml.startsWith('</', cursor);
    namePattern.lastIndex = cursor + (closing ? 2 : 1);
    const match = namePattern.exec(xml);
    requireThat(match, badXml);
    const tag = match[0];
    cursor = namePattern.lastIndex;
    if (closing) {
      endOfStart.lastIndex = cursor;
      const terminator = endOfStart.exec(xml);
      requireThat(stack.at(-1) === tag && terminator && !terminator[1], badXml);
      end?.(localName(tag), stack);
      stack.pop();
      cursor = endOfStart.lastIndex;
      continue;
    }
    const attributes = Object.create(null);
    let selfClosing = false;
    for (;;) {
      endOfStart.lastIndex = cursor;
      const terminator = endOfStart.exec(xml);
      if (terminator) {
        selfClosing = Boolean(terminator[1]);
        cursor = endOfStart.lastIndex;
        break;
      }
      attribute.lastIndex = cursor;
      const item = attribute.exec(xml);
      requireThat(item && !Object.hasOwn(attributes, item[1]), badXml);
      attributes[item[1]] = decodeEntities(item[2] ?? item[3]);
      cursor = attribute.lastIndex;
    }
    if (!stack.length) {
      requireThat(!foundRoot && localName(tag) === expectedRoot, badXml);
      foundRoot = true;
    }
    requireThat(stack.length < 64, badXml);
    const parent = stack.length ? localName(stack.at(-1)) : null;
    stack.push(tag);
    start?.(localName(tag), attributes, parent, stack.length);
    if (selfClosing) {
      end?.(localName(tag), stack);
      stack.pop();
    }
  }
  requireThat(foundRoot && !stack.length, badXml);
}

function parseTypes(xml) {
  const overrides = new Map();
  walkXml(xml, 'Types', {
    start(name, attributes, parent, depth) {
      if (depth !== 2 || parent !== 'Types' || !['Override', 'Default'].includes(name)) return;
      const type = attributes.ContentType ?? '';
      requireThat(!/macroenabled|vbaproject|(?:macro|dialog)sheet/i.test(type),
        '不支持含宏的工作簿，请另存为无宏 XLSX 或 CSV。');
      if (name === 'Override') {
        requireThat(attributes.PartName?.startsWith('/') && !overrides.has(attributes.PartName.slice(1)), badXml);
        overrides.set(attributes.PartName.slice(1), type);
      }
    },
  });
  return overrides;
}

function resolvePart(owner, target) {
  requireThat(typeof target === 'string' && target.length && !/[\\:#?\x00-\x1f]/u.test(target), badXml);
  const parts = target.startsWith('/') || !owner.includes('/') ? [] : owner.split('/').slice(0, -1);
  for (const segment of target.replace(/^\//, '').split('/')) {
    if (segment === '.') continue;
    if (segment === '..') {
      requireThat(parts.length, badXml);
      parts.pop();
    } else {
      requireThat(segment, badXml);
      parts.push(segment);
    }
  }
  requireThat(parts.length, badXml);
  return parts.join('/');
}

function parseRelationships(xml, owner) {
  const relationships = new Map();
  walkXml(xml, 'Relationships', {
    start(name, { Id, Type, Target, TargetMode }, parent, depth) {
      if (depth !== 2 || name !== 'Relationship' || parent !== 'Relationships') return;
      requireThat(Id && Type && !relationships.has(Id), badXml);
      const namespace = relationshipNamespaces.find(prefix => Type.startsWith(`${prefix}/`));
      const kind = namespace ? Type.slice(namespace.length + 1) : '';
      const supported = ['officeDocument', 'worksheet', 'styles', 'sharedStrings'].includes(kind);
      const path = supported && (!TargetMode || TargetMode === 'Internal') ? resolvePart(owner, Target) : null;
      if (supported) requireThat(path, '工作簿引用了外部组件，请另存为完整的 XLSX 工作簿。');
      relationships.set(Id, { kind, path });
    },
  });
  return relationships;
}

function relationshipsPath(part) {
  const slash = part.lastIndexOf('/') + 1;
  return `${part.slice(0, slash)}_rels/${part.slice(slash)}.rels`;
}

function parseWorkbook(xml) {
  const sheets = [];
  let date1904 = false;
  let foundProperties = false;
  let foundSheets = false;
  walkXml(xml, 'workbook', {
    start(name, attributes, parent, depth) {
      if (name === 'workbookPr' && depth === 2) {
        requireThat(!foundProperties && /^(?:0|1|true|false)$/.test(attributes.date1904 ?? '0'), badXml);
        foundProperties = true;
        date1904 = attributes.date1904 === '1' || attributes.date1904 === 'true';
      }
      if (name === 'sheets' && depth === 2) {
        requireThat(!foundSheets, badXml);
        foundSheets = true;
      }
      if (name !== 'sheet' || parent !== 'sheets' || depth !== 3) return;
      if (attributes.state && attributes.state !== 'visible') {
        requireThat(['hidden', 'veryHidden'].includes(attributes.state), badXml);
        return;
      }
      const relation = Object.keys(attributes).find(key => key.endsWith(':id'));
      requireThat(attributes.name && relation && attributes[relation], badXml);
      requireThat(sheets.length < maxSheets, 'XLSX 可见工作表超过 16 张，请保留账单工作表再导入。');
      sheets.push({ name: attributes.name, id: attributes[relation] });
    },
  });
  return { sheets, date1904 };
}

const xmlText = (value, literal) => literal ? value : decodeEntities(value);
const excelText = value => value.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));

function appendText(value, literal, initial) {
  const combined = initial + xmlText(value, literal);
  requireThat(combined.length <= maxCellText, 'XLSX 中有超过长度限制的单元格。');
  return combined;
}

function parseSharedStrings(xml) {
  const strings = [];
  let item = null;
  walkXml(xml, 'sst', {
    start(name, attributes, parent, depth) {
      if (name === 'si' && depth === 2 && parent === 'sst') item = '';
    },
    characters(value, literal, stack) {
      if (item === null || localName(stack.at(-1)) !== 't') return;
      const parent = localName(stack.at(-2));
      if (parent === 'si' || (parent === 'r' && localName(stack.at(-3)) === 'si')) {
        item = appendText(value, literal, item);
      }
    },
    end(name, stack) {
      if (name === 'si' && stack.length === 2) {
        requireThat(strings.length < maxCells, 'XLSX 共享文本过多，请分批导出。');
        strings.push(excelText(item ?? ''));
        item = null;
      }
    },
  });
  return strings;
}

function natural(value, maximum) {
  if (!/^\d{1,10}$/.test(value ?? '')) return null;
  const number = Number(value);
  return number <= maximum ? number : null;
}

function dateStyle(id, format) {
  if (format === undefined) {
    return {
      date: (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58),
      // Some localized IDs are time formats in one locale and dates in another.
      dateOnly: (id >= 14 && id <= 17) || (id >= 27 && id <= 31) || [36, 50, 51, 54, 57, 58].includes(id),
    };
  }
  const tokens = format.replace(/"[^"]*"|\\.|_.|\*.|\[(?![hms]+\])[^\]]*\]/gi, '');
  return { date: /[ymdhs]/i.test(tokens), dateOnly: !/[hs]/i.test(tokens) };
}

function centsFormat(id, format) {
  if (format === undefined) return [2, 4, 39, 40].includes(id);
  const positive = format.replace(/"(?:CNY|人民币|[\p{Sc}\s元]*)"|\[\$[^\]]*\]|\\[\p{Sc}\s元]|_.|\*./gu, '')
    .split(';', 1)[0].replace(/[\p{Sc}\s元]/gu, '');
  return /^[#0]+(?:,[#0]{3})*\.00$/.test(positive);
}

function unsupportedMoneyFormat(id, format) {
  if (format === undefined) return [9, 10, 67, 68].includes(id);
  // Preserve raw values for the sheet preview. Currency, percent and scaling
  // tokens matter only when the user maps this numeric column to a CNY amount.
  const tokens = format.normalize('NFKC')
    .replace(/\[\$(?:¥|人民币|CNY|RMB)?(?:-[\w-]+)?\]/giu, '')
    .replace(/¥/gu, '');
  return /\p{Sc}|%|[0#?],(?![0#?])|美元|美金|港币|港元|日元|欧元|英镑|韩元|澳元|加元|新台币|新加坡元|\b(?:USD|HKD|EUR|GBP|JPY|KRW|AUD|CAD|TWD|SGD)\b/iu.test(tokens);
}

function parseStyles(xml) {
  const formats = new Map();
  const ids = [];
  walkXml(xml, 'styleSheet', {
    start(name, { numFmtId, formatCode }, parent, depth) {
      if (name === 'numFmt' && depth === 3 && parent === 'numFmts') {
        const id = natural(numFmtId, 65_535);
        requireThat(id !== null && typeof formatCode === 'string' && !formats.has(id) && formatCode.length <= 1024, badXml);
        formats.set(id, formatCode);
      }
      if (name === 'xf' && depth === 3 && parent === 'cellXfs') {
        const id = natural(numFmtId ?? '0', 65_535);
        requireThat(id !== null && ids.length < 65_536, badXml);
        ids.push(id);
      }
    },
  });
  return ids.map(id => {
    const format = formats.get(id);
    const unsupportedMoney = unsupportedMoneyFormat(id, format);
    return {
      ...dateStyle(id, format),
      unsupportedMoney,
      cents: !unsupportedMoney && centsFormat(id, format),
      padding: /^0{2,32}$/.test(format ?? '') ? format.length : 0,
    };
  });
}

// Expand SpreadsheetML decimal/exponent text without passing financial values through Number.
function decimal(value) {
  if (value.length > 128) return null;
  const parsed = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(value);
  if (!parsed) return null;
  const [, sign, whole = '', fraction, leadingFraction, exponent = '0'] = parsed;
  const digits = whole + (fraction ?? leadingFraction ?? '');
  const split = whole.length + Number(exponent);
  if (!Number.isSafeInteger(split) || Math.abs(split) > 128) return null;
  const integral = (split <= 0 ? '0' : digits.slice(0, split).padEnd(split, '0')).replace(/^0+(?=\d)/, '');
  const remainder = (split < 0 ? '0'.repeat(-split) + digits : digits.slice(split)).replace(/0+$/, '');
  if (integral.length + remainder.length > 128) return null;
  if (integral === '0' && !remainder) return '0';
  return `${sign === '-' ? '-' : ''}${integral}${remainder ? `.${remainder}` : ''}`;
}

const millisPerDay = 86_400_000;
const excelEpoch = Date.UTC(1899, 11, 31);
const excelEpoch1904 = Date.UTC(1904, 0, 1);

function makeSerialDate(value, date1904, dateOnly) {
  const number = Number(value);
  if (number < 0 || number >= (date1904 ? 2_957_004 : 2_958_466)) return null;
  const days = Math.floor(number);
  // Excel emulates a leap day in 1900. This date never occurred and cannot be posted.
  if (!date1904 && days === 60) return null;
  const base = date1904 ? excelEpoch1904 : excelEpoch;
  const adjustedDays = !date1904 && days > 60 ? days - 1 : days;
  const seconds = Math.min(86_399, Math.round((number - days) * 86_400));
  const date = new Date(base + adjustedDays * millisPerDay + seconds * 1000);
  if (dateOnly && !value.includes('.')) return date.toISOString().slice(0, 10);
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function makeIsoDate(value) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!match) return null;
  const [, date, time = '00:00:00', zone] = match;
  const civil = `${date}T${time}`;
  const local = new Date(`${civil}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== civil) return null;
  if (!match[2]) return date;
  if (!zone) return civil.replace('T', ' ');
  const utc = new Date(`${civil}${zone}`);
  if (!Number.isFinite(utc.getTime())) return null;
  const chinaTime = new Date(utc.getTime() + 8 * 60 * 60 * 1000).toISOString();
  return /^\d{4}-/.test(chinaTime) ? chinaTime.slice(0, 19).replace('T', ' ') : null;
}

function address(value) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
  requireThat(match, badXml);
  const column = [...match[1]].reduce((acc, letter) => acc * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  return { column, line: Number(match[2]) };
}

function cellValue(cell, strings, styles, date1904, row) {
  const { type, styleId, value, inline, formula, column } = cell;
  if (formula || type === 'e') {
    row.unsafeCells.push(column);
    return '';
  }
  if (type === 'inlineStr') return excelText(inline);
  if (!value) return '';
  if (type === 'str') return excelText(value);
  if (type === 's') {
    const index = natural(value, strings.length - 1);
    requireThat(index !== null, badXml);
    return strings[index];
  }
  if (type === 'b' && (value === '1' || value === '0')) {
    row.unsafeNumericIds.push(column);
    return value === '1' ? 'TRUE' : 'FALSE';
  }
  if (type === 'd') {
    const result = makeIsoDate(value);
    if (result) {
      row.unsafeNumericIds.push(column);
      return result;
    }
  } else if (type === 'n') {
    const number = decimal(value);
    const style = styles[styleId];
    if (number !== null && style?.date) {
      const result = makeSerialDate(number, date1904, style.dateOnly);
      if (result) {
        row.unsafeNumericIds.push(column);
        return result;
      }
    } else if (number !== null) {
      row.numericCells.push(column);
      if (style?.unsupportedMoney) (row.unsupportedMoneyCells ??= []).push(column);
      if (style?.cents) row.moneyDisplayCells.push(column);
      const identifier = /^\d+$/.test(number) ? number.padStart(style?.padding ?? 0, '0') : number;
      // Padding zeros come from the display format, not from unstable numeric digits.
      if (!/^\d{1,15}$/.test(number)) row.unsafeNumericIds.push(column);
      return identifier;
    }
  }
  row.unsafeCells.push(column);
  return '';
}

function parseWorksheet(xml, strings, styles, date1904, budget) {
  const rows = [];
  let row = null;
  let cell = null;
  let previousLine = 0;
  let rowsSeen = 0;
  let nextColumn = 0;
  let foundData = false;
  walkXml(xml, 'worksheet', {
    start(name, attributes, parent, depth) {
      if (name === 'sheetData' && depth === 2) {
        requireThat(!foundData, badXml);
        foundData = true;
      }
      if (name === 'row' && depth === 3 && parent === 'sheetData') {
        rowsSeen += 1;
        requireThat(rowsSeen <= maxRows, '工作表行数过多，请分批导出。');
        const line = natural(attributes.r, maxSheetRow);
        requireThat(!Object.hasOwn(attributes, 'r') || (line !== null && line > previousLine), badXml);
        row = { line, cells: [], unsafeNumericIds: [], unsafeCells: [], numericCells: [], moneyDisplayCells: [] };
        nextColumn = 0;
      }
      if (name === 'c' && depth === 4 && parent === 'row' && row) {
        budget.cells += 1;
        requireThat(budget.cells <= maxCells, 'XLSX 单元格过多，请分批导出。');
        const reference = attributes.r ? address(attributes.r) : { column: nextColumn, line: row.line ?? previousLine + 1 };
        requireThat(reference.line > previousLine && reference.line <= maxSheetRow && reference.column >= nextColumn
          && (row.line === null || row.line === reference.line), badXml);
        row.line = reference.line;
        nextColumn = reference.column + 1;
        const styleId = natural(attributes.s ?? '0', 65_535);
        requireThat(styleId !== null && (styleId === 0 || styleId < styles.length), badXml);
        cell = { type: attributes.t ?? 'n', styleId, column: reference.column,
          value: '', inline: '', formula: false, valueSeen: false, inlineSeen: false };
      }
      if (depth !== 5 || parent !== 'c' || !cell) return;
      if (name === 'f') {
        requireThat(!cell.formula, badXml);
        cell.formula = true;
      }
      if (name === 'v') {
        requireThat(!cell.valueSeen && !cell.inlineSeen, badXml);
        cell.valueSeen = true;
      }
      if (name === 'is') {
        requireThat(!cell.valueSeen && !cell.inlineSeen, badXml);
        cell.inlineSeen = true;
      }
    },
    characters(value, literal, stack) {
      if (!cell) return;
      const tag = localName(stack.at(-1));
      const parent = localName(stack.at(-2));
      if (tag === 'v' && stack.length === 5 && parent === 'c') cell.value = appendText(value, literal, cell.value);
      if (tag === 't' && ((stack.length === 6 && parent === 'is')
        || (stack.length === 7 && parent === 'r' && localName(stack.at(-3)) === 'is'))) {
        cell.inline = appendText(value, literal, cell.inline);
      }
    },
    end(name, stack) {
      if (name === 'c' && stack.length === 4 && cell && localName(stack.at(-2)) === 'row') {
        if (cell.value || cell.inline || cell.formula || cell.type === 'e') {
          requireThat(cell.column < maxColumns, 'XLSX 包含超过 128 个有效数据列。');
          while (row.cells.length < cell.column) row.cells.push('');
          row.cells.push(cellValue(cell, strings, styles, date1904, row));
        }
        cell = null;
      }
      if (name === 'row' && stack.length === 3 && row && localName(stack.at(-2)) === 'sheetData') {
        previousLine = row.line ?? previousLine + 1;
        requireThat(previousLine <= maxSheetRow, badXml);
        row.line = previousLine;
        if (row.cells.some(Boolean) || row.unsafeCells.length) rows.push(row);
        row = null;
      }
    },
  });
  return rows;
}

export async function readXlsx(bytes) {
  const entries = openZip(bytes);
  requireThat(entries.has(contentTypesPart) && entries.has('_rels/.rels'),
    '请选择解压后的 .xlsx 工作簿，暂不直接读取账单 ZIP。');
  const types = parseTypes(await xmlPart(entries, contentTypesPart));
  const root = parseRelationships(await xmlPart(entries, '_rels/.rels'), '');
  const main = [...root.values()].filter(item => item.kind === 'officeDocument');
  requireThat(main.length === 1 && types.get(main[0].path) === workbookType,
    '请选择无宏的 XLSX 工作簿。旧版 XLS 和 XLSM 暂不支持。');
  const workbookPath = main[0].path;
  const { sheets, date1904 } = parseWorkbook(await xmlPart(entries, workbookPath));
  const relationships = parseRelationships(await xmlPart(entries, relationshipsPath(workbookPath)), workbookPath);
  const findPart = kind => {
    const matches = [...relationships.values()].filter(item => item.kind === kind);
    requireThat(matches.length <= 1, badXml);
    return matches[0]?.path;
  };
  const stringsPart = findPart('sharedStrings');
  const stylePart = findPart('styles');
  const strings = stringsPart ? parseSharedStrings(await xmlPart(entries, stringsPart)) : [];
  const styles = stylePart ? parseStyles(await xmlPart(entries, stylePart)) : [];
  const workbook = [];
  const budget = { cells: 0 };
  const seen = new Set();
  for (const sheet of sheets) {
    const relation = relationships.get(sheet.id);
    requireThat(relation, badXml);
    if (relation.kind !== 'worksheet') continue;
    requireThat(!seen.has(relation.path), badXml);
    seen.add(relation.path);
    workbook.push({ name: sheet.name, rows: parseWorksheet(
      await xmlPart(entries, relation.path), strings, styles, date1904, budget,
    ) });
  }
  requireThat(workbook.length, 'XLSX 中没有可见的普通工作表。');
  return workbook;
}
