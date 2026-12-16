// libarchive.js — bounded archive import/export for rOS
// Supported input formats: ZIP, plain USTAR/POSIX TAR, and gzip-compressed TAR.
// XZ is reported as unsupported until a real decoder is provided. 7z remains
// optional and is not enabled by the default module list.

console.log("[libarchive] Initializing archive module...");

const ARCHIVE_LIMITS = Object.freeze({
  inputBytes: 128 * 1024 * 1024,
  expandedBytes: 256 * 1024 * 1024,
  entryBytes: 64 * 1024 * 1024,
  entries: 4096,
  pathLength: 1024,
  pathSegments: 32
});

function asBytes(buffer) {
  if (buffer instanceof Uint8Array) return buffer;
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  throw new TypeError("Archive input must be an ArrayBuffer or Uint8Array");
}

function detectFormat(buffer) {
  const bytes = asBytes(buffer);
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B) return "zip";
  if (bytes.length >= 2 && bytes[0] === 0x1F && bytes[1] === 0x8B) return "gz";
  if (bytes.length >= 6 && bytes[0] === 0xFD && bytes[1] === 0x37 && bytes[2] === 0x7A) return "xz";
  if (bytes.length >= 6 && bytes[0] === 0x37 && bytes[1] === 0x7A && bytes[2] === 0xBC) return "7z";
  if (bytes.length >= 265 && new TextDecoder().decode(bytes.subarray(257, 262)) === "ustar") return "tar";
  return "unknown";
}

function normaliseArchivePath(inputPath) {
  if (typeof inputPath !== "string") throw new Error("Archive contains a non-text path");
  if (!inputPath || inputPath.length > ARCHIVE_LIMITS.pathLength) {
    throw new Error("Archive contains an empty or excessively long path");
  }
  if (inputPath.includes("\\") || inputPath.includes("\0") || inputPath.startsWith("/")) {
    throw new Error("Archive contains an unsafe path: " + inputPath.slice(0, 120));
  }
  if (/^[A-Za-z]:/.test(inputPath) || inputPath.includes(":")) {
    throw new Error("Archive contains a drive-qualified or colon path");
  }

  // A leading ./ is common in TAR archives; remove it, then reject all
  // remaining empty, dot, or parent-directory components.
  let path = inputPath;
  while (path.startsWith("./")) path = path.slice(2);
  if (!path || path.endsWith("/")) throw new Error("Archive contains an invalid file path");

  const parts = path.split("/");
  if (parts.length > ARCHIVE_LIMITS.pathSegments) throw new Error("Archive path is too deeply nested");
  for (const part of parts) {
    if (!part || part === "." || part === "..") throw new Error("Archive contains a traversal or malformed path");
    if (part === "__proto__" || part === "prototype" || part === "constructor") {
      throw new Error("Archive contains a reserved path component");
    }
    if (/[\u0000-\u001f\u007f]/.test(part)) throw new Error("Archive path contains control characters");
  }
  return path;
}

function createFileMap() {
  return Object.create(null);
}

function addFile(files, path, data, state) {
  const safePath = normaliseArchivePath(path);
  if (Object.prototype.hasOwnProperty.call(files, safePath)) {
    throw new Error("Archive contains a duplicate file path: " + safePath);
  }

  const bytes = asBytes(data);
  if (bytes.byteLength > ARCHIVE_LIMITS.entryBytes) {
    throw new Error("Archive entry exceeds the per-file size limit: " + safePath);
  }
  if (state.count + 1 > ARCHIVE_LIMITS.entries) throw new Error("Archive contains too many entries");
  if (state.totalBytes + bytes.byteLength > ARCHIVE_LIMITS.expandedBytes) {
    throw new Error("Archive expands beyond the total size limit");
  }

  // A regular file cannot also be the parent directory of another file.
  const parts = safePath.split("/");
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    if (Object.prototype.hasOwnProperty.call(files, parent)) {
      throw new Error("Archive contains conflicting file and directory paths");
    }
  }
  const prefix = safePath + "/";
  for (const existing of Object.keys(files)) {
    if (existing.startsWith(prefix)) {
      throw new Error("Archive contains conflicting file and directory paths");
    }
  }

  files[safePath] = bytes;
  state.count++;
  state.totalBytes += bytes.byteLength;
}

function parseTarNumber(field, label) {
  const bytes = asBytes(field);
  if (bytes.length && (bytes[0] & 0x80)) {
    // GNU base-256 positive number. The next-highest bit is the sign bit.
    if (bytes[0] & 0x40) throw new Error("Negative TAR " + label + " is not supported");
    let value = BigInt(bytes[0] & 0x3F);
    for (let i = 1; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("TAR " + label + " is too large");
    return Number(value);
  }

  const text = new TextDecoder().decode(bytes).replace(/\0.*$/, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("Invalid TAR " + label);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid TAR " + label);
  return value;
}

function decodeTarString(field) {
  const bytes = asBytes(field);
  const zero = bytes.indexOf(0);
  const end = zero === -1 ? bytes.length : zero;
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
}

function parseTar(buffer) {
  const bytes = asBytes(buffer);
  const files = createFileMap();
  const state = { count: 0, totalBytes: 0 };
  let offset = 0;
  let headersSeen = 0;

  while (offset + 512 <= bytes.length) {
    if (++headersSeen > ARCHIVE_LIMITS.entries) throw new Error("TAR contains too many entries");
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(value => value === 0)) break;

    const storedChecksum = parseTarNumber(header.subarray(148, 156), "checksum");
    let calculatedChecksum = 0;
    for (let i = 0; i < 512; i++) {
      calculatedChecksum += (i >= 148 && i < 156) ? 32 : header[i];
    }
    if (storedChecksum !== calculatedChecksum) throw new Error("TAR header checksum mismatch");

    const name = decodeTarString(header.subarray(0, 100));
    const prefix = decodeTarString(header.subarray(345, 500));
    const rawPath = prefix ? prefix + "/" + name : name;
    if (!rawPath) throw new Error("TAR entry has an empty path");

    const size = parseTarNumber(header.subarray(124, 136), "entry size");
    if (size > ARCHIVE_LIMITS.entryBytes) throw new Error("TAR entry exceeds the per-file size limit");
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedEnd = dataStart + Math.ceil(size / 512) * 512;

    if (!Number.isSafeInteger(dataEnd) || dataEnd > bytes.length || paddedEnd > bytes.length) {
      throw new Error("TAR entry is truncated or has an invalid size");
    }

    if (type === "0" || type === "\0" || type === "7") {
      addFile(files, rawPath, bytes.slice(dataStart, dataEnd), state);
    } else if (type === "5") {
      if (size !== 0) throw new Error("TAR directory entry unexpectedly contains data");
      // Directories are represented implicitly by their contained files.
      let directoryPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
      while (directoryPath.startsWith("./")) directoryPath = directoryPath.slice(2);
      if (directoryPath && directoryPath !== ".") normaliseArchivePath(directoryPath);
    } else {
      throw new Error("Unsupported TAR entry type: " + type);
    }

    offset = paddedEnd;
  }

  if (state.count === 0) throw new Error("TAR archive contains no regular files");
  return files;
}

// JSZip collapses entries that share a name, keeping only the last one, so
// duplicate paths cannot be detected from the loaded archive. The central
// directory is read directly to see every name the archive actually contains.
function readZipCentralDirectoryNames(bytes) {
  const minimumEocd = 22;
  const searchStart = Math.max(0, bytes.length - (0xFFFF + minimumEocd));
  let eocd = -1;
  for (let i = bytes.length - minimumEocd; i >= searchStart; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4B && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("ZIP archive has no end-of-central-directory record");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totalEntries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);

  // ZIP64 markers mean the archive is larger or denser than this importer
  // accepts, so it is rejected rather than inspected partially.
  if (totalEntries === 0xFFFF || centralSize === 0xFFFFFFFF || centralOffset === 0xFFFFFFFF) {
    throw new Error("ZIP64 archives are not supported");
  }
  if (totalEntries > ARCHIVE_LIMITS.entries) throw new Error("Archive contains too many entries");

  const names = [];
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (offset + 46 > bytes.length) throw new Error("ZIP central directory is truncated");
    if (bytes[offset] !== 0x50 || bytes[offset + 1] !== 0x4B ||
        bytes[offset + 2] !== 0x01 || bytes[offset + 3] !== 0x02) {
      throw new Error("ZIP central directory entry is malformed");
    }
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + 46;
    if (nameStart + nameLength > bytes.length) throw new Error("ZIP central directory entry is truncated");
    names.push(bytes.subarray(nameStart, nameStart + nameLength));
    offset = nameStart + nameLength + extraLength + commentLength;
  }
  return names;
}

function assertNoDuplicateZipPaths(names) {
  const seen = new Set();
  for (const name of names) {
    const key = Array.from(name).join(",");
    if (seen.has(key)) {
      throw new Error("Archive contains a duplicate file path: " +
        new TextDecoder().decode(name).slice(0, 120));
    }
    seen.add(key);
  }
}

// JSZip keeps the compressed payload of a loaded entry in `_data`. Regular
// entries expose the uncompressed size, but zero-length entries are represented
// by a Promise payload with no size metadata. Those entries decompress to an
// empty buffer, so they are accepted here and still bounded after extraction.
// Any other shape is malformed metadata and is rejected.
function zipEntrySizeMetadata(entry) {
  const data = entry._data;
  if (data && typeof data === "object" && typeof data.uncompressedSize === "number") {
    return { known: true, size: data.uncompressedSize };
  }
  if (data && typeof data.then === "function") {
    return { known: false, size: 0 };
  }
  throw new Error("ZIP entry has missing or invalid size metadata");
}

function validateZipMetadata(archive) {
  const names = Object.keys(archive.files);
  if (names.length > ARCHIVE_LIMITS.entries) throw new Error("Archive contains too many entries");

  let advertisedTotal = 0;
  const paths = new Set();
  for (const name of names) {
    const entry = archive.files[name];
    const originalName = entry.unsafeOriginalName || name;
    let pathForValidation = entry.dir && originalName.endsWith("/")
      ? originalName.slice(0, -1) : originalName;
    if (entry.dir) {
      while (pathForValidation.startsWith("./")) pathForValidation = pathForValidation.slice(2);
      if (!pathForValidation || pathForValidation === ".") continue;
    }
    const safePath = normaliseArchivePath(pathForValidation);
    if (paths.has(safePath)) throw new Error("Archive contains duplicate paths");
    paths.add(safePath);

    if (entry.dir) continue;
    const permissions = entry.unixPermissions;
    const mode = typeof permissions === "number" ? permissions
      : (typeof permissions === "string" ? Number.parseInt(permissions, 8) : 0);
    if (Number.isFinite(mode) && (mode & 0o170000) === 0o120000) {
      throw new Error("ZIP symbolic links are not supported");
    }

    const { known, size } = zipEntrySizeMetadata(entry);
    if (known) {
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error("ZIP entry has missing or invalid size metadata");
      }
      if (size > ARCHIVE_LIMITS.entryBytes) throw new Error("ZIP entry exceeds the per-file size limit");
      advertisedTotal += size;
      if (!Number.isSafeInteger(advertisedTotal) || advertisedTotal > ARCHIVE_LIMITS.expandedBytes) {
        throw new Error("Archive expands beyond the total size limit");
      }
    }
  }
}

function validateExtractedEntries(entries) {
  const files = createFileMap();
  const state = { count: 0, totalBytes: 0 };
  for (const entry of entries) {
    if (!entry || typeof entry.name !== "string" || entry.buffer == null) {
      throw new Error("Archive extractor returned an invalid entry");
    }
    addFile(files, entry.name, entry.buffer, state);
  }
  return files;
}

// Archive-level password options are intentionally not handled here.
// .rdi encryption wraps the entire packed archive in crypto.js.
ros.libarchive = {
  limits: ARCHIVE_LIMITS,
  async unpack(buffer) {
    const bytes = asBytes(buffer);
    if (bytes.byteLength === 0) throw new Error("Archive is empty");
    if (bytes.byteLength > ARCHIVE_LIMITS.inputBytes) throw new Error("Archive exceeds the compressed size limit");

    const format = detectFormat(bytes);
    let files;

    switch (format) {
      case "zip": {
        if (typeof JSZip === "undefined") throw new Error("ZIP support is not available");
        assertNoDuplicateZipPaths(readZipCentralDirectoryNames(bytes));
        const zip = new JSZip();
        const archive = await zip.loadAsync(bytes);
        validateZipMetadata(archive);

        files = createFileMap();
        const state = { count: 0, totalBytes: 0 };
        for (const name of Object.keys(archive.files)) {
          const entry = archive.files[name];
          if (entry.dir) continue;
          const originalName = entry.unsafeOriginalName || name;
          const content = await entry.async("uint8array");
          const { known, size: expectedSize } = zipEntrySizeMetadata(entry);
          if (known && content.byteLength !== expectedSize) {
            throw new Error("ZIP entry size did not match its metadata");
          }
          // Entries without advertised size metadata (JSZip's empty-file
          // representation) are still bounded by addFile after extraction.
          addFile(files, originalName, content, state);
        }
        break;
      }
      case "gz": {
        if (!ros.lzma || typeof ros.lzma.decompressGzip !== "function") {
          throw new Error("GZIP support is not available");
        }
        const raw = await ros.lzma.decompressGzip(bytes, ARCHIVE_LIMITS.expandedBytes);
        if (raw.byteLength > ARCHIVE_LIMITS.expandedBytes) throw new Error("GZIP archive expands beyond the total size limit");
        files = parseTar(raw);
        break;
      }
      case "xz":
        throw new Error("XZ archives are not supported by this build");
      case "7z": {
        if (!ros["7z"] || typeof ros["7z"].extract !== "function") {
          throw new Error("7z support is not installed");
        }
        // The optional 7z adapter must itself enforce decompression limits.
        // Post-extraction limits here are an additional validation layer only.
        files = validateExtractedEntries(await ros["7z"].extract(bytes));
        break;
      }
      case "tar":
        files = parseTar(bytes);
        break;
      default:
        throw new Error("Unsupported or unrecognised archive format");
    }

    if (!files || Object.keys(files).length === 0) throw new Error("Archive contains no usable files");
    return files;
  },

  async pack(inputFiles = {}) {
    if (typeof JSZip === "undefined") throw new Error("ZIP support is not available");
    if (!inputFiles || typeof inputFiles !== "object") throw new TypeError("Files must be an object");

    const names = Object.keys(inputFiles);
    if (names.length > ARCHIVE_LIMITS.entries) throw new Error("Too many files to pack");

    const zip = new JSZip();
    const state = { count: 0, totalBytes: 0 };
    const checked = createFileMap();
    for (const name of names) {
      const value = inputFiles[name];
      addFile(checked, name, value, state);
    }
    for (const name of Object.keys(checked)) zip.file(name, checked[name]);

    const packed = await zip.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: { level: 6 }
    });
    if (packed.byteLength > ARCHIVE_LIMITS.inputBytes) throw new Error("Packed diskette exceeds the export size limit");
    return packed;
  }
};

console.log("[libarchive] Archive module ready");
