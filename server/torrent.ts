import crypto from 'node:crypto';
import type { TorrentFileEntry } from '../src/types.ts';

type BencodeValue = number | Buffer | BencodeValue[] | { [key: string]: BencodeValue };

interface DecodeResult {
  value: BencodeValue;
  nextIndex: number;
  infoSliceStart?: number;
  infoSliceEnd?: number;
}

function decodeValue(buf: Buffer, offset: number, captureInfoSlice = false): DecodeResult {
  if (offset >= buf.length) {
    throw new Error('Unexpected end of bencoded torrent data.');
  }

  const byte = buf[offset];

  // Integer: i<num>e
  if (byte === 0x69) {
    const endIdx = buf.indexOf(0x65, offset + 1);
    if (endIdx === -1) {
      throw new Error('Unterminated bencoded integer.');
    }
    const rawNum = buf.subarray(offset + 1, endIdx).toString('ascii');
    const num = Number(rawNum);
    if (!Number.isSafeInteger(num) && !/^-?\d+$/.test(rawNum)) {
      throw new Error('Invalid bencoded integer.');
    }
    return { value: num, nextIndex: endIdx + 1 };
  }

  // List: l<items>e
  if (byte === 0x6c) {
    const items: BencodeValue[] = [];
    let cursor = offset + 1;
    while (cursor < buf.length && buf[cursor] !== 0x65) {
      const res = decodeValue(buf, cursor, false);
      items.push(res.value);
      cursor = res.nextIndex;
    }
    if (cursor >= buf.length || buf[cursor] !== 0x65) {
      throw new Error('Unterminated bencoded list.');
    }
    return { value: items, nextIndex: cursor + 1 };
  }

  // Dictionary: d<key><value>...e
  if (byte === 0x64) {
    const dict: { [key: string]: BencodeValue } = {};
    let cursor = offset + 1;
    let infoSliceStart: number | undefined;
    let infoSliceEnd: number | undefined;

    while (cursor < buf.length && buf[cursor] !== 0x65) {
      const keyRes = decodeValue(buf, cursor, false);
      if (!Buffer.isBuffer(keyRes.value)) {
        throw new Error('Bencoded dictionary key must be a byte string.');
      }
      const key = keyRes.value.toString('utf8');
      cursor = keyRes.nextIndex;

      const valStart = cursor;
      const valRes = decodeValue(buf, cursor, false);
      cursor = valRes.nextIndex;

      if (captureInfoSlice && key === 'info') {
        infoSliceStart = valStart;
        infoSliceEnd = cursor;
      }

      dict[key] = valRes.value;
    }
    if (cursor >= buf.length || buf[cursor] !== 0x65) {
      throw new Error('Unterminated bencoded dictionary.');
    }
    return { value: dict, nextIndex: cursor + 1, infoSliceStart, infoSliceEnd };
  }

  // Byte string: <len>:<bytes>
  if (byte >= 0x30 && byte <= 0x39) {
    const colonIdx = buf.indexOf(0x3a, offset);
    if (colonIdx === -1) {
      throw new Error('Invalid bencoded byte string length.');
    }
    const lenStr = buf.subarray(offset, colonIdx).toString('ascii');
    const len = Number.parseInt(lenStr, 10);
    if (Number.isNaN(len) || len < 0 || colonIdx + 1 + len > buf.length) {
      throw new Error('Bencoded byte string length out of bounds.');
    }
    const start = colonIdx + 1;
    return {
      value: buf.subarray(start, start + len),
      nextIndex: start + len,
    };
  }

  throw new Error(`Invalid bencode token at offset ${offset}.`);
}

export interface ParsedTorrent {
  name: string;
  infoHash: string;
  totalLength: number;
  pieceLength: number;
  pieceHashes: string[];
  files: TorrentFileEntry[];
  trackers: string[];
  webSeeds: string[];
}

function asString(val: BencodeValue | undefined): string | null {
  if (Buffer.isBuffer(val)) return val.toString('utf8');
  return null;
}

function asDict(val: BencodeValue | undefined): { [key: string]: BencodeValue } | null {
  if (val && typeof val === 'object' && !Buffer.isBuffer(val) && !Array.isArray(val)) {
    return val;
  }
  return null;
}

export type { BencodeValue };

export function decodeBencode(buf: Buffer): BencodeValue {
  return decodeValue(buf, 0, false).value;
}

export function parseInfoDictBuffer(rawInfo: Buffer): {
  name: string;
  infoHash: string;
  totalLength: number;
  pieceLength: number;
  pieceHashes: string[];
  files: TorrentFileEntry[];
} {
  const decoded = decodeValue(rawInfo, 0, false);
  const infoDict = asDict(decoded.value);
  if (!infoDict) {
    throw new Error('Metadata is not a valid bencoded info dictionary.');
  }

  const infoHash = crypto.createHash('sha1').update(rawInfo).digest('hex');
  const name = asString(infoDict.name) || `torrent-${infoHash.slice(0, 8)}`;
  const pieceLength = typeof infoDict['piece length'] === 'number' ? infoDict['piece length'] : 262144;

  const piecesBuf = Buffer.isBuffer(infoDict.pieces) ? infoDict.pieces : Buffer.alloc(0);
  const pieceHashes: string[] = [];
  const hasRealPieces = piecesBuf.length >= 20 && !piecesBuf.every((b) => b === 0);
  if (hasRealPieces) {
    for (let i = 0; i + 20 <= piecesBuf.length; i += 20) {
      pieceHashes.push(piecesBuf.subarray(i, i + 20).toString('hex'));
    }
  }

  const files: TorrentFileEntry[] = [];
  let totalLength = 0;

  if (Array.isArray(infoDict.files)) {
    let offset = 0;
    for (let idx = 0; idx < infoDict.files.length; idx++) {
      const fDict = asDict(infoDict.files[idx]);
      if (!fDict) continue;
      const len = typeof fDict.length === 'number' ? fDict.length : 0;
      const pathParts = Array.isArray(fDict.path)
        ? fDict.path.map((p) => asString(p) || '').filter(Boolean)
        : [];
      const relPath = pathParts.length > 0 ? pathParts.join('/') : name;
      files.push({ index: idx, path: relPath, length: len, offset, selected: true, downloadedBytes: 0 });
      offset += len;
    }
    totalLength = offset;
  } else {
    totalLength = typeof infoDict.length === 'number' ? infoDict.length : 0;
    files.push({ index: 0, path: name, length: totalLength, offset: 0, selected: true, downloadedBytes: 0 });
  }

  return {
    name,
    infoHash,
    totalLength,
    pieceLength,
    pieceHashes,
    files,
  };
}

export function parseTorrentBuffer(buf: Buffer): ParsedTorrent {
  if (buf.length > 16 * 1024 * 1024) {
    throw new Error('Torrent file exceeds 16 MB limit.');
  }

  const decoded = decodeValue(buf, 0, true);
  const root = asDict(decoded.value);
  if (!root) {
    throw new Error('Torrent file root is not a bencoded dictionary.');
  }

  const infoDict = asDict(root.info);
  if (!infoDict || decoded.infoSliceStart === undefined || decoded.infoSliceEnd === undefined) {
    throw new Error('Torrent file is missing required info dictionary.');
  }

  const rawInfo = buf.subarray(decoded.infoSliceStart, decoded.infoSliceEnd);
  const infoMeta = parseInfoDictBuffer(rawInfo);

  const trackerSet = new Set<string>();
  const primaryAnnounce = asString(root.announce);
  if (primaryAnnounce) trackerSet.add(primaryAnnounce);

  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) {
        for (const item of tier) {
          const url = asString(item);
          if (url) trackerSet.add(url);
        }
      }
    }
  }

  const webSeeds: string[] = [];
  const urlList = root['url-list'];
  if (Buffer.isBuffer(urlList)) {
    const s = urlList.toString('utf8').trim();
    if (s) webSeeds.push(s);
  } else if (Array.isArray(urlList)) {
    for (const item of urlList) {
      const s = asString(item);
      if (s && s.trim()) webSeeds.push(s.trim());
    }
  }

  return {
    ...infoMeta,
    trackers: Array.from(trackerSet),
    webSeeds,
  };
}

export function encodeBencode(val: BencodeValue): Buffer {
  if (typeof val === 'number') {
    return Buffer.from(`i${Math.trunc(val)}e`, 'ascii');
  }
  if (Buffer.isBuffer(val)) {
    return Buffer.concat([Buffer.from(`${val.length}:`, 'ascii'), val]);
  }
  if (Array.isArray(val)) {
    return Buffer.concat([Buffer.from('l'), ...val.map((item) => encodeBencode(item)), Buffer.from('e')]);
  }
  if (val && typeof val === 'object') {
    const keys = Object.keys(val).sort();
    const parts: Buffer[] = [Buffer.from('d')];
    for (const k of keys) {
      const kBuf = Buffer.from(k, 'utf8');
      parts.push(Buffer.from(`${kBuf.length}:`, 'ascii'), kBuf, encodeBencode(val[k]));
    }
    parts.push(Buffer.from('e'));
    return Buffer.concat(parts);
  }
  return Buffer.from('0:');
}

export interface ParsedMagnet {
  infoHash: string;
  name: string;
  trackers: string[];
  webSeeds: string[];
}

function base32ToHex(base32: string): string | null {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = base32.toUpperCase().replace(/=+$/, '');
  let bits = '';
  for (const ch of clean) {
    const val = alphabet.indexOf(ch);
    if (val === -1) return null;
    bits += val.toString(2).padStart(5, '0');
  }
  if (bits.length < 160) return null;
  let hex = '';
  for (let i = 0; i + 4 <= 160; i += 4) {
    hex += Number.parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

export function parseMagnetUri(uri: string): ParsedMagnet {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith('magnet:?')) {
    throw new Error('Invalid magnet URI.');
  }

  const query = trimmed.slice(8);
  const params = new URLSearchParams(query);
  const xtValues = params.getAll('xt');
  let infoHash = '';

  for (const xt of xtValues) {
    const matchHex = xt.match(/^urn:btih:([a-fA-F0-9]{40})$/i);
    if (matchHex) {
      infoHash = matchHex[1].toLowerCase();
      break;
    }
    const matchB32 = xt.match(/^urn:btih:([A-Z2-7]{32})$/i);
    if (matchB32) {
      const converted = base32ToHex(matchB32[1]);
      if (converted) {
        infoHash = converted;
        break;
      }
    }
  }

  if (!infoHash) {
    throw new Error('Magnet URI must contain a valid urn:btih infoHash.');
  }

  const dn = params.get('dn')?.trim();
  const trackers = params.getAll('tr').map((t) => t.trim()).filter(Boolean);
  const webSeeds = [
    ...params.getAll('ws').map((w) => w.trim()).filter(Boolean),
    ...params.getAll('as').map((a) => a.trim()).filter(Boolean),
  ];

  return {
    infoHash,
    name: dn || `magnet-${infoHash.slice(0, 8)}`,
    trackers,
    webSeeds,
  };
}
