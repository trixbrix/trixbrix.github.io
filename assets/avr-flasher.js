// Installer for the older All-In-One Controller: an ATmega328P whose Optiboot
// bootloader speaks STK500 v1 over the CP2102N. esptool-js can't talk to it.
//
// The bootloader is reached by a reset through DTR and leaves by itself after
// about a second without a command. It sits in its own part of the flash and
// is never written here, so an interrupted installation can be repeated.
//
// The firmware doesn't report a version. The page reads the flash and compares
// it with every published version.

const PAGE = 128;
const APP_END = 0x7e00; // Optiboot starts here
const OK = 0x10, INSYNC = 0x14, EOP = 0x20;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

class Stk500 {
  constructor(port) {
    this.port = port;
    this.buf = [];
    this.wake = null;
  }

  async open(baudRate) {
    await this.port.open({ baudRate, bufferSize: 8192 });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          for (const b of value) this.buf.push(b);
          if (this.wake) this.wake();
        }
      } catch (err) {
        this.lost = err;
        if (this.wake) this.wake();
      }
    })();
  }

  async close() {
    try { await this.reader.cancel(); } catch {}
    try { await this.pump; } catch {}
    try { this.reader.releaseLock(); } catch {}
    try { this.writer.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
  }

  async take(n, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (this.buf.length < n) {
      const left = deadline - Date.now();
      if (this.lost) throw fail('write', 'connection lost');
      if (left <= 0) throw fail('write', 'the controller stopped answering');
      let timer;
      await new Promise((r) => { this.wake = r; timer = setTimeout(r, left); });
      clearTimeout(timer);
      this.wake = null;
    }
    return this.buf.splice(0, n);
  }

  // Send a command, expect INSYNC, n bytes of answer, OK.
  async cmd(bytes, n = 0, timeoutMs = 1000) {
    await this.writer.write(new Uint8Array([...bytes, EOP]));
    const r = await this.take(n + 2, timeoutMs);
    if (r[0] !== INSYNC || r[n + 1] !== OK) throw fail('write', 'unexpected answer from the controller');
    return r.slice(1, n + 1);
  }

  async enterBootloader() {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
      await sleep(50);
      await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
      await sleep(100);
      for (let i = 0; i < 6; i++) {
        this.buf.length = 0;
        try {
          await this.cmd([0x30], 0, 150);
          await sleep(50); // answers to earlier, late syncs
          this.buf.length = 0;
          return true;
        } catch (err) {
          if (this.lost) throw err;
        }
      }
    }
    return false;
  }

  signature() { return this.cmd([0x75], 3); }

  setAddress(byteAddress) {
    const word = byteAddress >> 1;
    return this.cmd([0x55, word & 0xff, word >> 8]);
  }

  async read(length, onProgress = () => {}) {
    const out = new Uint8Array(length);
    for (let a = 0; a < length; a += PAGE) {
      await this.setAddress(a);
      out.set((await this.cmd([0x74, 0, PAGE, 0x46], PAGE)).slice(0, length - a), a);
      onProgress(Math.min(a + PAGE, length) / length);
    }
    return out;
  }

  async write(image, onProgress) {
    for (let a = 0; a < image.length; a += PAGE) {
      const page = new Uint8Array(PAGE).fill(0xff);
      page.set(image.slice(a, a + PAGE));
      await this.setAddress(a);
      await this.cmd([0x64, 0, PAGE, 0x46, ...page], 0, 2000);
      onProgress(Math.min(a + PAGE, image.length) / image.length);
    }
  }

  leave() { return this.cmd([0x51]); }
}

const same = (a, b) => a.length >= b.length && b.every((x, i) => a[i] === x);

async function fetchImage(url) {
  let r;
  try { r = await fetch(url); } catch (err) { throw fail('download', err.message); }
  if (!r.ok) throw fail('download', `HTTP ${r.status}`);
  const image = new Uint8Array(await r.arrayBuffer());
  if (!image.length || image.length > APP_END) throw fail('download', 'the firmware file has a wrong size');
  return image;
}

async function connect(port, manifest) {
  const stk = new Stk500(port);
  try {
    await stk.open(manifest.baud);
    if (!(await stk.enterBootloader())) { await stk.close(); return null; }
    const sig = await stk.signature();
    if (sig.join() !== manifest.signature.join()) { await stk.close(); return null; }
    return stk;
  } catch (err) {
    await stk.close();
    throw err;
  }
}

// The driver device-page.js uses instead of improv + esptool-js.
// versions: published version numbers, the newest first.
export function avrDriver({ manifestUrl, versions }) {
  const imageUrl = (v) => new URL(`firmware/${v}/firmware.bin`, manifestUrl).toString();

  return {
    // -> the state of the flow panel, or null when no such controller answers
    async check(port, manifest) {
      const images = await Promise.all(versions().map(async (v) => [v, await fetchImage(imageUrl(v))]));
      const stk = await connect(port, manifest);
      if (!stk) return null;
      try {
        const flash = await stk.read(Math.max(...images.map(([, i]) => i.length)));
        await stk.leave();
        const known = images.find(([, image]) => same(flash, image));
        return known ? { kind: 'detected', version: known[0] } : { kind: 'oldFirmware' };
      } finally {
        await stk.close();
      }
    },

    // Writes and reads back. Throws with .code: download, connect or write.
    async install(port, manifest, onProgress) {
      onProgress({ stage: 'downloading' });
      const image = await fetchImage(imageUrl(manifest.version));
      onProgress({ stage: 'connecting' });
      let stk;
      try { stk = await connect(port, manifest); } catch (err) { throw fail('connect', err.message); }
      if (!stk) throw fail('connect', 'the bootloader does not answer');
      try {
        await stk.write(image, (f) => onProgress({ stage: 'writing', percent: Math.round(f * 100) }));
        onProgress({ stage: 'verifying' });
        if (!same(await stk.read(image.length), image)) throw fail('write', 'the controller holds something else than was written');
        await stk.leave();
      } finally {
        await stk.close();
      }
    },
  };
}
