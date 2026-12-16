'use strict';

/**
 * AntigravityQuotaBar — 輕量零相依 ASAR 讀寫與完整性驗證引擎
 * 支援：
 * 1. 唯讀解析 ASAR 標頭與檔案配置 (readAsarLayout)
 * 2. 原位修改既有檔案並安全新增自訂模組檔案 (patchAndInjectAsar)
 * 3. 自動產生符合 Electron ASAR 規範的 SHA-256 區塊雜湊 (integrity)
 */

const fs = require('fs');
const crypto = require('crypto');

const BLOCK_SIZE = 4 * 1024 * 1024;

function computeIntegrity(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  } else {
    for (let i = 0; i < buf.length; i += BLOCK_SIZE) {
      blocks.push(crypto.createHash('sha256').update(buf.subarray(i, i + BLOCK_SIZE)).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: BLOCK_SIZE,
    blocks
  };
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseAsarArchive(archivePath) {
  const data = fs.readFileSync(archivePath);
  if (data.length < 16 || data.readUInt32LE(0) !== 4) {
    throw new Error(`無效的 ASAR 標頭：${archivePath}`);
  }
  const headerSize = data.readUInt32LE(4);
  const headerSize2 = data.readUInt32LE(8);
  const jsonSize = data.readUInt32LE(12);
  if (
    headerSize < 8 ||
    headerSize2 !== headerSize - 4 ||
    jsonSize > headerSize2 - 4 ||
    8 + headerSize > data.length
  ) {
    throw new Error(`ASAR 標頭損毀或截斷：${archivePath}`);
  }
  const payloadStart = 8 + headerSize;
  const header = JSON.parse(data.subarray(16, 16 + jsonSize).toString('utf8'));
  return { data, payloadStart, header };
}

function walkAsarEntries(node, prefix, inheritedUnpacked, data, payloadStart, onFile) {
  if (!node || !node.files || typeof node.files !== 'object') {
    throw new Error('ASAR 目錄節點結構無效');
  }
  for (const [name, entry] of Object.entries(node.files)) {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error(`不安全的 ASAR 路徑名稱：${name}`);
    }
    const relative = prefix ? `${prefix}/${name}` : name;
    const unpacked = Boolean(inheritedUnpacked || entry.unpacked);
    if (entry.files) {
      walkAsarEntries(entry, relative, unpacked, data, payloadStart, onFile);
      continue;
    }
    if (entry.link !== undefined) {
      onFile({ relative, entry, unpacked, isLink: true, body: null });
      continue;
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`無效的 ASAR 檔案大小：${relative}`);
    }
    let body = null;
    if (!unpacked) {
      const offset = Number(entry.offset);
      if (
        !/^\d+$/.test(String(entry.offset)) ||
        !Number.isSafeInteger(offset) ||
        offset + entry.size > data.length - payloadStart
      ) {
        throw new Error(`無效的 ASAR 檔案偏移量：${relative}`);
      }
      body = data.subarray(payloadStart + offset, payloadStart + offset + entry.size);
    }
    onFile({ relative, entry, unpacked, isLink: false, body });
  }
}

function readAsarLayout(archivePath) {
  const { data, payloadStart, header } = parseAsarArchive(archivePath);
  const files = new Map();
  walkAsarEntries(header, '', false, data, payloadStart, ({ relative, entry, unpacked, isLink, body }) => {
    if (isLink) {
      files.set(relative, { link: entry.link, unpacked });
    } else {
      files.set(relative, { size: entry.size, unpacked, body });
    }
  });
  return { files, header };
}

function readAsarText(archivePath, relPath) {
  const layout = readAsarLayout(archivePath);
  const entry = layout.files.get(relPath);
  if (!entry || !entry.body) return null;
  return entry.body.toString('utf8');
}

function ensureHeaderParent(header, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) throw new Error(`無效的相對路徑：${relPath}`);
  let cur = header;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cur.files) cur.files = {};
    if (!cur.files[seg]) cur.files[seg] = { files: {} };
    if (!cur.files[seg].files) {
      throw new Error(`路徑衝突（既為檔案又為目錄）：${parts.slice(0, i + 1).join('/')}`);
    }
    cur = cur.files[seg];
  }
  if (!cur.files) cur.files = {};
  return { parent: cur, fileName: parts[parts.length - 1] };
}

/**
 * 讀取來源 ASAR，套用檔案修改函式 (modifyMap) 與新增檔案內容 (addMap)，
 * 產生全新的完整 ASAR 寫入至 destAsarPath。
 *
 * @param {string} sourceAsarPath
 * @param {string} destAsarPath
 * @param {Map<string, (origText: string) => string>} modifyMap
 * @param {Map<string, Buffer|string>} addMap
 */
function patchAndInjectAsar(sourceAsarPath, destAsarPath, modifyMap = new Map(), addMap = new Map()) {
  const { data, payloadStart, header } = parseAsarArchive(sourceAsarPath);

  // 先對既有檔案記錄其原始內容
  const existingPayloads = new Map();
  walkAsarEntries(header, '', false, data, payloadStart, ({ relative, unpacked, isLink, body }) => {
    if (!isLink && !unpacked) {
      existingPayloads.set(relative, body);
    }
  });

  // 將 addMap 的新檔案寫入 header 結構（若已存在則覆蓋）
  const addedBuffers = new Map();
  for (const [relPath, content] of addMap.entries()) {
    const normalized = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const { parent, fileName } = ensureHeaderParent(header, normalized);
    parent.files[fileName] = {
      size: buf.length,
      offset: '0',
      integrity: computeIntegrity(buf)
    };
    addedBuffers.set(normalized, buf);
  }

  // 重新遍歷整個 header（含既有檔案與新增檔案），計算新 offset 與新 payload
  const bodyChunks = [];
  let currentOffset = 0;
  const modifiedList = [];
  const addedList = [];

  function rebuildTree(node, prefix, inheritedUnpacked) {
    if (!node.files) return;
    for (const [name, entry] of Object.entries(node.files)) {
      const relative = prefix ? `${prefix}/${name}` : name;
      const unpacked = Boolean(inheritedUnpacked || entry.unpacked);
      if (entry.files) {
        rebuildTree(entry, relative, unpacked);
        continue;
      }
      if (entry.link !== undefined || unpacked) {
        continue;
      }

      let fileBuf;
      if (addedBuffers.has(relative)) {
        fileBuf = addedBuffers.get(relative);
        addedList.push(relative);
      } else {
        fileBuf = existingPayloads.get(relative);
        if (!fileBuf) {
          throw new Error(`重建 ASAR 時找不到原始檔案內容：${relative}`);
        }
        if (modifyMap.has(relative)) {
          const origText = fileBuf.toString('utf8');
          const nextText = modifyMap.get(relative)(origText);
          fileBuf = Buffer.from(nextText, 'utf8');
          modifiedList.push(relative);
        }
      }

      entry.size = fileBuf.length;
      entry.offset = String(currentOffset);
      entry.integrity = computeIntegrity(fileBuf);
      bodyChunks.push(fileBuf);
      currentOffset += fileBuf.length;
    }
  }

  rebuildTree(header, '', false);

  const newJsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const newJsonSize = newJsonBuf.length;
  const alignedJsonSize = Math.ceil(newJsonSize / 4) * 4;
  const newHeaderSize2 = 4 + alignedJsonSize;
  const newHeaderSize = 4 + newHeaderSize2;

  const headerPre = Buffer.alloc(16 + alignedJsonSize);
  headerPre.writeUInt32LE(4, 0);
  headerPre.writeUInt32LE(newHeaderSize, 4);
  headerPre.writeUInt32LE(newHeaderSize2, 8);
  headerPre.writeUInt32LE(newJsonSize, 12);
  newJsonBuf.copy(headerPre, 16);

  const outBuf = Buffer.concat([headerPre, ...bodyChunks]);
  fs.writeFileSync(destAsarPath, outBuf);

  return {
    modifiedFiles: modifiedList,
    addedFiles: addedList,
    totalBytes: outBuf.length
  };
}

module.exports = {
  computeIntegrity,
  sha256File,
  parseAsarArchive,
  readAsarLayout,
  readAsarText,
  patchAndInjectAsar
};
