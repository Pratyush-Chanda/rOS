// lzma.js — bounded gzip decompression for rOS.
// XZ/LZMA is deliberately reported as unsupported until a decoder is integrated.

console.log("[lzma] Initializing decompression module...");

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Failed to load decompression library"));
    document.head.appendChild(script);
  });
}

let pakoLoadPromise = null;
function ensurePako() {
  if (typeof pako !== "undefined") return Promise.resolve();
  if (!pakoLoadPromise) {
    pakoLoadPromise = loadScript("https://cdnjs.cloudflare.com/ajax/libs/pako/2.1.0/pako.min.js")
      .catch(error => {
        pakoLoadPromise = null;
        throw error;
      });
  }
  return pakoLoadPromise;
}

ros.lzma = {
  async decompress() {
    throw new Error("XZ/LZMA decompression is not supported by this build");
  },

  async decompressGzip(buffer, maxOutputBytes = 256 * 1024 * 1024) {
    await ensurePako();
    if (typeof pako === "undefined" || typeof pako.Inflate !== "function") {
      throw new Error("GZIP decoder is unavailable");
    }
    if (!(buffer instanceof Uint8Array)) buffer = new Uint8Array(buffer);

    const chunks = [];
    let total = 0;
    const inflater = new pako.Inflate();
    inflater.onData = chunk => {
      total += chunk.byteLength;
      if (total > maxOutputBytes) {
        throw new Error("GZIP data expands beyond the configured size limit");
      }
      chunks.push(chunk);
    };

    try {
      inflater.push(buffer, true);
    } catch (error) {
      throw new Error("GZIP decompression failed: " + error.message);
    }
    if (inflater.err) throw new Error("GZIP decompression failed: " + inflater.msg);
    if (!inflater.ended) throw new Error("GZIP stream did not finish correctly");

    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  }
};

console.log("[lzma] Decompression module ready");
