// ─────────────────────────────────────────────────────────────────────────
// OFFICE TEXT — the readable text of a Word, Excel, PowerPoint or PDF file, so
// Hannibal can read and summarise Fred's OneDrive / SharePoint documents.
//
// No extra packages: .docx/.xlsx/.pptx are zip files of XML, read here with
// Node's own zlib. PDFs get a best-effort read (text drawn with simple fonts);
// a scanned or oddly encoded PDF may come back empty, which is said honestly.
//
//   extractText(buffer, name) → { ok, kind, text } or { ok:false, error }
// ─────────────────────────────────────────────────────────────────────────
'use strict';

const zlib = require('zlib');

// ── zip ──
function unzip(buf) {
  const files = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    files.set(name, () => {
      const lnl = buf.readUInt16LE(local + 26), lel = buf.readUInt16LE(local + 28);
      const start = local + 30 + lnl + lel;
      const data = buf.slice(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`zip method ${method} not supported`);
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}
const read = (files, name) => (files.has(name) ? files.get(name)().toString('utf8') : '');

function xmlDecode(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}
const tidy = (t) => t.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const byNumber = (a, b) => (Number((a.match(/(\d+)\.xml$/) || [])[1]) || 0) - (Number((b.match(/(\d+)\.xml$/) || [])[1]) || 0);

// Word: paragraphs (w:p) with their runs of text (w:t), tabs and breaks.
function docxText(files) {
  const parts = ['word/document.xml', ...[...files.keys()].filter((k) => /^word\/(header|footer|footnotes)\d*\.xml$/.test(k))];
  return tidy(parts.map((p) => read(files, p)
    .replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n').replace(/<\/w:tc>/g, ' | ')
    .replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g, (_, t) => `\u0001${t}\u0002`)
    .replace(/<[^>]+>/g, '')
    .replace(/\u0001([\s\S]*?)\u0002/g, (_, t) => xmlDecode(t))).join('\n\n'));
}

// PowerPoint: each slide's text (a:t), then its speaker notes.
function pptxText(files) {
  const slides = [...files.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort(byNumber);
  const textOf = (xml) => xml.replace(/<\/a:p>/g, '\n').replace(/<a:t>([\s\S]*?)<\/a:t>/g, (_, t) => `\u0001${t}\u0002`)
    .replace(/<[^>]+>/g, '').replace(/\u0001([\s\S]*?)\u0002/g, (_, t) => xmlDecode(t));
  return tidy(slides.map((s, i) => {
    const n = (s.match(/slide(\d+)\.xml$/) || [])[1];
    const notes = read(files, `ppt/notesSlides/notesSlide${n}.xml`);
    return `— Slide ${i + 1} —\n${textOf(read(files, s))}${notes ? `\n(notes: ${tidy(textOf(notes)).replace(/\n/g, ' ')})` : ''}`;
  }).join('\n\n'));
}

// Excel: every sheet as rows of cells (A | B | C), shared strings resolved.
function xlsxText(files, { maxRows = 400 } = {}) {
  const shared = [];
  for (const si of read(files, 'xl/sharedStrings.xml').match(/<si>[\s\S]*?<\/si>/g) || []) {
    shared.push(xmlDecode((si.match(/<t(?:\s[^>]*)?>[\s\S]*?<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  }
  const names = [];
  for (const m of read(files, 'xl/workbook.xml').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)) names.push(xmlDecode(m[1]));
  const sheets = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort(byNumber);
  return tidy(sheets.map((s, i) => {
    const rows = [];
    for (const row of read(files, s).match(/<row\b[\s\S]*?<\/row>/g) || []) {
      if (rows.length >= maxRows) { rows.push('… (more rows)'); break; }
      const cells = [];
      for (const c of row.match(/<c\b[^>]*(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
        const type = (c.match(/\bt="([^"]+)"/) || [])[1];
        const v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        const inline = (c.match(/<is>[\s\S]*?<\/is>/) || [])[0];
        let val = '';
        if (type === 's' && v != null) val = shared[Number(v)] || '';
        else if (type === 'inlineStr' && inline) val = xmlDecode(inline.replace(/<[^>]+>/g, ''));
        else if (v != null) val = xmlDecode(v);
        cells.push(val.replace(/\s+/g, ' ').trim());
      }
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (cells.length) rows.push(cells.join(' | '));
    }
    return `— Sheet: ${names[i] || `Sheet ${i + 1}`} —\n${rows.join('\n') || '(empty)'}`;
  }).join('\n\n'));
}

// PDF (best effort): inflate the content streams and pull the strings shown by
// Tj / TJ / ' / ". Fonts with their own encodings come out empty or garbled.
function pdfText(buf) {
  const s = buf.toString('latin1');
  const out = [];
  const re = /stream\r?\n/g; let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    const dict = s.slice(Math.max(0, m.index - 400), m.index);
    let data = Buffer.from(s.slice(start, end), 'latin1');
    if (/\/FlateDecode/.test(dict.slice(dict.lastIndexOf('<<')))) {
      try { data = zlib.inflateSync(data); } catch (_) { try { data = zlib.inflateSync(data.slice(0, data.length - 2)); } catch (__) { continue; } }
    } else if (/\/Filter/.test(dict.slice(dict.lastIndexOf('<<')))) continue;
    const c = data.toString('latin1');
    if (!/\bBT\b/.test(c)) continue;
    for (const bt of c.match(/BT[\s\S]*?ET/g) || []) {
      const line = [];
      for (const op of bt.match(/\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")|\[(?:\\.|[^\]])*\]\s*TJ|T\*|Td|TD/g) || []) {
        if (/^(T\*|Td|TD)$/.test(op)) { line.push('\n'); continue; }
        for (const str of op.match(/\((?:\\.|[^\\)])*\)/g) || []) {
          line.push(str.slice(1, -1).replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) => ({ n: '\n', r: '', t: '\t', b: '', f: '' }[e] ?? (/^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : e))));
        }
      }
      out.push(line.join('').replace(/\n+/g, '\n'));
    }
  }
  const text = tidy(out.join('\n'));
  // Mostly unreadable characters = an encoding we can't read.
  const bad = (text.match(/[^\x20-\x7e -ɏ\n\t]/g) || []).length;
  return text && bad / text.length < 0.2 ? text : '';
}

function extractText(buf, name = '') {
  const ext = (String(name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  try {
    if (['docx', 'docm', 'dotx'].includes(ext)) return { ok: true, kind: 'Word', text: docxText(unzip(buf)) };
    if (['pptx', 'pptm', 'ppsx'].includes(ext)) return { ok: true, kind: 'PowerPoint', text: pptxText(unzip(buf)) };
    if (['xlsx', 'xlsm'].includes(ext)) return { ok: true, kind: 'Excel', text: xlsxText(unzip(buf)) };
    if (ext === 'pdf') {
      const text = pdfText(buf);
      return text ? { ok: true, kind: 'PDF', text } : { ok: false, error: 'this PDF has no text I can read (it may be a scan); open it on screen instead' };
    }
    if (['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'htm', 'tsv', 'yml', 'yaml'].includes(ext)) {
      let text = buf.toString('utf8');
      if (/^html?$/.test(ext)) text = text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ');
      return { ok: true, kind: 'text', text: tidy(text) };
    }
    if (['doc', 'xls', 'ppt'].includes(ext)) return { ok: false, error: `.${ext} is the old Office format; I can only read the newer .${ext}x files` };
    return { ok: false, error: `I can't read .${ext || '?'} files` };
  } catch (e) {
    return { ok: false, error: `could not read the file: ${e.message}` };
  }
}

module.exports = { extractText, unzip, docxText, pptxText, xlsxText, pdfText };
