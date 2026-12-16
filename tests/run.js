import "../initrd/init/modules/init.js";
import "../initrd/init/modules/fs.js";
import "../initrd/init/modules/cache.js";
import "../initrd/init/modules/memfs.js";
import "../initrd/init/modules/ini-parser.js";
import "../initrd/init/modules/events.js";
import "../initrd/init/modules/ipc.js";
import "../initrd/init/modules/proc.js";
import "../initrd/init/modules/nanoid.js";
import "../initrd/init/modules/apps.js";
import "../initrd/init/modules/shell.js";
import "../initrd/init/modules/libarchive.js";

const results = document.getElementById("results");
const summary = document.getElementById("summary");
let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (!condition) throw new Error(message || "Assertion failed");
}

async function test(name, callback) {
  const item = document.createElement("li");
  try {
    await callback();
    item.className = "pass";
    item.textContent = "PASS — " + name;
    passed++;
  } catch (error) {
    item.className = "fail";
    item.textContent = "FAIL — " + name + ": " + error.message;
    failed++;
    console.error("[rOS tests]", name, error);
  }
  results.appendChild(item);
}

function writeAscii(target, offset, length, value) {
  for (let index = 0; index < Math.min(length, value.length); index++) {
    target[offset + index] = value.charCodeAt(index);
  }
}


async function withZipFixture(entries, callback) {
  const previous = window.JSZip;
  window.JSZip = class {
    async loadAsync() {
      return { files: entries };
    }
  };
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete window.JSZip;
    else window.JSZip = previous;
  }
}

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// Builds a real, uncompressed ZIP so the importer's own central-directory
// parsing is exercised instead of a synthetic signature.
function makeZip(entries) {
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = typeof entry.content === "string" ? encoder.encode(entry.content) : (entry.content || new Uint8Array(0));
    const crc = crc32(data);

    const local = new Uint8Array(30 + name.length + data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, 0, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length;
  }

  const localSize = offset;
  const centralSize = centrals.reduce((total, part) => total + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, localSize, true);

  const total = localSize + centralSize + eocd.length;
  const archive = new Uint8Array(total);
  let cursor = 0;
  for (const part of locals) { archive.set(part, cursor); cursor += part.length; }
  for (const part of centrals) { archive.set(part, cursor); cursor += part.length; }
  archive.set(eocd, cursor);
  return archive;
}

function makeTar(path, content, type = "0") {
  const payload = new TextEncoder().encode(content);
  const paddedLength = Math.ceil(payload.length / 512) * 512;
  const archive = new Uint8Array(512 + paddedLength + 1024);
  const header = archive.subarray(0, 512);

  writeAscii(header, 0, 100, path);
  writeAscii(header, 100, 8, "0000644");
  writeAscii(header, 108, 8, "0000000");
  writeAscii(header, 116, 8, "0000000");
  writeAscii(header, 124, 12, payload.length.toString(8).padStart(11, "0") + "\0");
  writeAscii(header, 136, 12, "00000000000\0");
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  writeAscii(header, 257, 6, "ustar\0");
  writeAscii(header, 263, 2, "00");

  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeAscii(header, 148, 8, checksum.toString(8).padStart(6, "0") + "\0 ");

  archive.set(payload, 512);
  return archive;
}

await test("INI parser handles CRLF and LF line endings", () => {
  const parsed = ros["ini-parser"].parse("username=alice\r\n[desktop]\r\nshowHome=1\n");
  assert(parsed.username === "alice", "Top-level value did not parse");
  assert(parsed.desktop.showHome === "1", "Section value did not parse");
});

await test("INI parser creates prototype-safe configuration objects", () => {
  const parsed = ros["ini-parser"].parse("__proto__=kept\nconstructor=value");
  assert(Object.getPrototypeOf(parsed) === null, "Parsed config should have a null prototype");
  assert(parsed["__proto__"] === "kept", "Own __proto__ value should be preserved as data");
});

await test("INI stringify and parse round-trip", () => {
  const source = { username: "alice", desktop: { iconSize: "medium", showDocs: "1" } };
  const text = ros["ini-parser"].stringify(source);
  assert(text.includes("\n"), "INI serializer did not emit real line breaks");
  const parsed = ros["ini-parser"].parse(text);
  assert(parsed.username === "alice" && parsed.desktop.showDocs === "1", "Round-trip values differ");
});

await test("filesystem preserves empty files and supports replacement", () => {
  ros.fs.write("empty.bin", new Uint8Array(0));
  assert(ros.fs.exists("empty.bin"), "Empty file should exist");
  assert(ros.fs.read("empty.bin") instanceof Uint8Array, "Empty file should remain readable");
  ros.fs.replaceAll({ "fresh.txt": new TextEncoder().encode("fresh") });
  assert(!ros.fs.exists("empty.bin"), "Replacement should remove previous files");
  assert(ros.fs.exists("fresh.txt"), "Replacement file should be present");
});

await test("TAR importer accepts a normal nested file", async () => {
  const files = await ros.libarchive.unpack(makeTar("./Documents/notes/readme.txt", "hello"));
  assert(Object.keys(files).length === 1, "Expected exactly one file");
  assert(new TextDecoder().decode(files["Documents/notes/readme.txt"]) === "hello", "File bytes differ");
});

await test("TAR importer rejects parent-directory traversal", async () => {
  let rejected = false;
  try { await ros.libarchive.unpack(makeTar("../outside.txt", "bad")); }
  catch { rejected = true; }
  assert(rejected, "Traversal path was accepted");
});

await test("TAR importer rejects absolute paths", async () => {
  let rejected = false;
  try { await ros.libarchive.unpack(makeTar("/etc/passwd", "bad")); }
  catch { rejected = true; }
  assert(rejected, "Absolute path was accepted");
});

await test("TAR importer rejects link entries", async () => {
  let rejected = false;
  try { await ros.libarchive.unpack(makeTar("Documents/link", "", "2")); }
  catch { rejected = true; }
  assert(rejected, "Symbolic-link entry was accepted");
});

await test("TAR importer verifies header checksums", async () => {
  const archive = makeTar("Documents/check.txt", "data");
  archive[0] ^= 1;
  let rejected = false;
  try { await ros.libarchive.unpack(archive); }
  catch { rejected = true; }
  assert(rejected, "Corrupt TAR header was accepted");
});


await test("ZIP importer accepts a safe file and ignores root directory metadata", async () => {
  await withZipFixture({
    "./": { dir: true, unsafeOriginalName: "./" },
    "Documents/note.txt": {
      dir: false,
      unsafeOriginalName: "Documents/note.txt",
      _data: { uncompressedSize: 4 },
      async: async () => new TextEncoder().encode("note")
    }
  }, async () => {
    const files = await ros.libarchive.unpack(makeZip([{ name: "Documents/note.txt", content: "note" }]));
    assert(new TextDecoder().decode(files["Documents/note.txt"]) === "note", "ZIP contents differ");
  });
});

await test("ZIP importer accepts zero-length entries without size metadata", async () => {
  await withZipFixture({
    "Documents/.placeholder": {
      dir: false,
      unsafeOriginalName: "Documents/.placeholder",
      // JSZip represents empty entries with a Promise payload and no
      // uncompressedSize metadata.
      _data: Promise.resolve(new Uint8Array(0)),
      async: async () => new Uint8Array(0)
    },
    "Documents/note.txt": {
      dir: false,
      unsafeOriginalName: "Documents/note.txt",
      _data: { uncompressedSize: 4 },
      async: async () => new TextEncoder().encode("note")
    }
  }, async () => {
    const files = await ros.libarchive.unpack(makeZip([
      { name: "Documents/.placeholder", content: "" },
      { name: "Documents/note.txt", content: "note" }
    ]));
    assert(Object.keys(files).length === 2, "Expected both entries to be imported");
    assert(files["Documents/.placeholder"] instanceof Uint8Array, "Empty entry should be imported as data");
    assert(files["Documents/.placeholder"].byteLength === 0, "Empty entry should stay empty");
    assert(new TextDecoder().decode(files["Documents/note.txt"]) === "note", "Non-empty entry differs");
  });
});

await test("ZIP importer rejects duplicate paths in the central directory", async () => {
  await withZipFixture({
    "Documents/note.txt": {
      dir: false,
      unsafeOriginalName: "Documents/note.txt",
      _data: { uncompressedSize: 4 },
      async: async () => new TextEncoder().encode("note")
    }
  }, async () => {
    let rejected = false;
    try {
      await ros.libarchive.unpack(makeZip([
        { name: "Documents/note.txt", content: "one" },
        { name: "Documents/note.txt", content: "two" }
      ]));
    } catch {
      rejected = true;
    }
    assert(rejected, "Duplicate ZIP path was accepted");
  });
});

await test("ZIP importer rejects traversal paths before extraction", async () => {
  await withZipFixture({
    "../escape.txt": {
      dir: false,
      unsafeOriginalName: "../escape.txt",
      _data: { uncompressedSize: 1 },
      async: async () => new Uint8Array([120])
    }
  }, async () => {
    let rejected = false;
    try { await ros.libarchive.unpack(makeZip([{ name: "../escape.txt", content: "x" }])); }
    catch { rejected = true; }
    assert(rejected, "ZIP traversal path was accepted");
  });
});

await test("ZIP importer rejects symbolic links", async () => {
  await withZipFixture({
    "Documents/link": {
      dir: false,
      unsafeOriginalName: "Documents/link",
      unixPermissions: 0o120777,
      _data: { uncompressedSize: 1 },
      async: async () => new Uint8Array([120])
    }
  }, async () => {
    let rejected = false;
    try { await ros.libarchive.unpack(makeZip([{ name: "Documents/link", content: "x" }])); }
    catch { rejected = true; }
    assert(rejected, "ZIP symbolic link was accepted");
  });
});

await test("ZIP importer rejects oversized entry metadata before extraction", async () => {
  await withZipFixture({
    "Documents/huge.bin": {
      dir: false,
      unsafeOriginalName: "Documents/huge.bin",
      _data: { uncompressedSize: 65 * 1024 * 1024 },
      async: async () => { throw new Error("Entry should not be inflated"); }
    }
  }, async () => {
    let rejected = false;
    try { await ros.libarchive.unpack(makeZip([{ name: "Documents/huge.bin", content: "x" }])); }
    catch { rejected = true; }
    assert(rejected, "Oversized ZIP entry was accepted");
  });
});


await test("cache safely stores false values and special keys", () => {
  ros.cache.setApp("__proto__", false);
  assert(ros.cache.getApp("__proto__") === false, "False cache value was lost");
  assert(Object.getPrototypeOf(ros.cache.app) === null, "Cache namespace should have a null prototype");
  assert(ros.cache.deleteApp("__proto__"), "Cache deletion should report success");
});

await test("temporary filesystem preserves empty files and special paths", () => {
  const files = Object.create(null);
  files["__proto__"] = new Uint8Array([7]);
  files["empty"] = new Uint8Array(0);
  ros.memfs.mount("test-volume", files);
  assert(ros.memfs.read("test-volume", "__proto__")[0] === 7, "Special path was not stored as data");
  assert(ros.memfs.exists("test-volume", "empty"), "Empty file should exist");
  assert(ros.memfs.read("test-volume", "empty") instanceof Uint8Array, "Empty file should remain readable");
  assert(ros.memfs.unmount("test-volume"), "Unmount should report success");
  assert(!ros.memfs.exists("test-volume", "empty"), "Unmount should remove the mount");
});

await test("event subscriptions can be removed", () => {
  let calls = 0;
  const remove = ros.events.on("ros:test:unsubscribe", () => calls++);
  ros.events.emit("ros:test:unsubscribe", {});
  remove();
  ros.events.emit("ros:test:unsubscribe", {});
  assert(calls === 1, "Removed listener still received an event");
});

await test("IPC subscriptions can be removed", () => {
  let calls = 0;
  const remove = ros.ipc.receive("test-unsubscribe", () => calls++);
  ros.ipc.send("test-unsubscribe", {});
  remove();
  ros.ipc.send("test-unsubscribe", {});
  assert(calls === 1, "Removed IPC listener still received a message");
});


await test("application registration rejects duplicate and invalid identifiers", () => {
  let duplicateRejected = false;
  let invalidRejected = false;
  try { ros.apps.register("test", () => null); } catch { duplicateRejected = true; }
  try { ros.apps.register("../bad", () => null); } catch { invalidRejected = true; }
  assert(duplicateRejected, "Duplicate application was accepted");
  assert(invalidRejected, "Invalid application identifier was accepted");
});

await test("window-backed application tasks end when their window closes", () => {
  ros.windows = {
    open: () => ({ dataset: { winId: "test-app-window" } })
  };
  const opened = ros.apps.launch("test");
  assert(opened?.dataset?.winId === "test-app-window", "Built-in app did not return its window");
  assert(ros.proc.listTasks().length === 1, "Running app task was not tracked");
  ros.events.emit("ros:window:closed", { id: "test-app-window" });
  assert(ros.proc.listTasks().length === 0, "Closing the app window did not remove its task");
});

await test("completed and failed application launches do not leave stale tasks", () => {
  ros.apps.register("test-immediate", () => 42);
  ros.apps.launch("test-immediate");
  assert(ros.proc.listTasks().length === 0, "Completed app left a task behind");

  ros.apps.register("test-failure", () => { throw new Error("expected test failure"); });
  ros.apps.launch("test-failure");
  assert(ros.proc.listTasks().length === 0, "Failed app left a task behind");
});

await test("shell reports simulated process information as simulated", () => {
  const help = ros.shell.exec("help");
  assert(/\bps\b/.test(help) && /\buptime\b/.test(help), "Shell help does not list the process commands");

  const empty = ros.shell.exec("ps");
  assert(/simulated/i.test(empty), "Empty process list is not labelled as simulated");

  ros.proc.addTask({ pid: "test-pid", name: "test-app", state: "running", windowId: "test-window" });
  const listing = ros.shell.exec("ps");
  assert(/SIMULATED/i.test(listing), "Process listing is not labelled as simulated");
  assert(/not host processes/i.test(listing), "Process listing does not distinguish itself from host processes");
  assert(listing.includes("test-app") && listing.includes("test-pid"), "Process listing is missing the simulated task");
  ros.proc.removeTask("test-pid");

  const uptime = ros.shell.exec("uptime");
  assert(/simulated/i.test(uptime) && /not host uptime/i.test(uptime), "Uptime output is not labelled as simulated");
});

summary.textContent = passed + " passed, " + failed + " failed.";
summary.className = failed ? "fail" : "pass";
