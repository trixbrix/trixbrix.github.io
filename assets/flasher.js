// Trixbrix firmware installer, built directly on esptool-js.
//
// Replaces the esp-web-tools install dialog, which is made for Wi-Fi devices:
// it offers "Connect to Wi-Fi" to anything that answers improv-serial, and
// its only settings control is a generic "Erase device" checkbox. Our
// controllers have no Wi-Fi, so the page runs the install itself and asks
// about settings in its own words.
//
// Same sequence as esp-web-tools' src/flash.ts: connect, pick the build for
// the detected chip, download the parts, write them, hard reset.

import { ESPLoader, Transport } from 'https://cdn.jsdelivr.net/npm/esptool-js@0.6.1/+esm';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FlashError extends Error {
  // code: 'connect' | 'flashUnreadable' | 'unsupported' | 'download' | 'write' | 'efuse'
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const errText = (err) => (err && err.message ? err.message : String(err));
const hex = (n, width = 8) => `0x${(n >>> 0).toString(16).padStart(width, '0')}`;
const isSilentFlash = (id) => id === 0xffffff || id === 0;

// ---- Connection -------------------------------------------------------------
//
// The usual auto-reset circuit: DTR asserted (true) pulls IO0 low only while
// RTS is not, RTS asserted pulls EN low only while DTR is not.

// A Transport that leaves an open port as it is: ESPLoader.main() opens the
// port and starts reading, which here may have happened already, with IO0
// held low on that port (closing it would let go of DTR, and so of IO0).
class OpenTransport extends Transport {
  async connect(baud, options) {
    if (this.device.readable) return;
    await super.connect(baud, options);
  }

  async readLoop() {
    if (this.reading) return;
    this.reading = true;
    try {
      await super.readLoop();
    } finally {
      this.reading = false;
    }
  }
}

function newLoader(port) {
  const transport = new OpenTransport(port);
  const esploader = new ESPLoader({ transport, baudrate: 115200, enableTracing: false });
  return { transport, esploader };
}

// Connect through esptool-js's own reset; resolves to the flash ID.
async function connect(esploader) {
  try {
    await esploader.main();
    return (await esploader.readFlashId()) & 0xffffff;
  } catch (err) {
    throw new FlashError('connect', errText(err));
  }
}

// The chip has just restarted into the ROM bootloader on its own: sync with
// it without a reset, then the same as connect(). The stub went with the
// restart. Resolves to the flash ID.
async function syncAfterRestart(esploader) {
  await sleep(600);
  esploader.IS_STUB = false;
  esploader.syncStubDetected = false;
  try {
    await esploader.main('no_reset');
  } catch (err) {
    throw new FlashError('connect', `no bootloader after the restart: ${errText(err)}`);
  }
  return (await esploader.readFlashId()) & 0xffffff;
}

// Always leave the chip running its firmware, even after a failed connect left
// it half-way into the bootloader (esp-web-tools does the same). IO0 is let go
// first, in case restartIntoDownload() held it low.
async function finish(transport, esploader) {
  try {
    await transport.setDTR(false);
    await transport.setRTS(true);
    await sleep(100);
    await esploader.after();
  } catch {}
  try { await transport.disconnect(); } catch {}
}

// ---- Restart into the bootloader without the reset circuit ------------------
//
// From the bootloader, restart the chip straight back into it, without the
// DTR/RTS reset. That reset is unreliable from a browser: Chrome changes DTR
// and RTS one after the other (kSerialSplitDtrAndRts), so going from "EN low"
// to "IO0 low" passes through DTR=RTS=1 for one USB transfer, which releases
// EN with IO0 still high, and boards with a small EN capacitor (Switch
// Controller 2.11) then boot their program instead. Here IO0 is held low
// (DTR alone: EN stays high) and the RTC watchdog resets the chip with its
// "RTC reset" action, the one reset besides EN that samples the strapping
// pins again (a CPU or system reset keeps the old ones; tested 2026-12-01).
// The chip comes back in the ROM bootloader, eFuses freshly applied.

const RTC_WDT = {
  CONFIG0: 0x3ff4808c,
  CONFIG1: 0x3ff48090,  // stage 0 timeout, RTC slow clock ticks
  FEED: 0x3ff480a0,
  WPROTECT: 0x3ff480a4,
};
const RTC_WDT_KEY = 0x50d83aa1;
const RTC_WDT_STG_RESET_RTC = 4;
const RTC_WDT_CONFIG0 = ((1 << 31)                     // enable
  | (RTC_WDT_STG_RESET_RTC << 28)                      // stage 0: RTC reset
  | (7 << 14) | (7 << 11)) >>> 0;                      // CPU/system reset pulse lengths
const RTC_WDT_TICKS = 30000;                           // ~0.2 s at the ~150 kHz RTC clock

async function restartIntoDownload(esploader) {
  await esploader.transport.setDTR(true); // IO0 low
  await sleep(20);
  await esploader.writeReg(RTC_WDT.WPROTECT, RTC_WDT_KEY);
  await esploader.writeReg(RTC_WDT.CONFIG1, RTC_WDT_TICKS);
  await esploader.writeReg(RTC_WDT.CONFIG0, RTC_WDT_CONFIG0);
  await esploader.writeReg(RTC_WDT.FEED, (1 << 31) >>> 0);
  return syncAfterRestart(esploader);
}

// ---- Ask our firmware to restart into the bootloader -----------------------
//
// The same restart, done by the firmware (v5 and later): an improv-serial RPC
// of our own, 0xB0, which it acks and then fires the RTC watchdog with the
// "RTC reset" action (src/improv/improv_handler.cpp in the firmware repo).
// IO0 is held low first, with DTR alone: EN is low only at DTR released and
// RTS asserted, so no step on the way resets the chip. Older firmware answers
// the unknown RPC with an improv error, anything else not at all.

const IMPROV_TYPE_ERROR_STATE = 0x02;
const IMPROV_TYPE_RPC = 0x03;
const IMPROV_TYPE_RPC_RESPONSE = 0x04;
const IMPROV_ERROR_UNKNOWN_RPC = 0x02;
const RPC_REBOOT_TO_BOOTLOADER = 0xb0;
const BOOTLOADER_ASK_AT = [0, 400, 1200];  // ms; the firmware may still be starting
const BOOTLOADER_ASK_TIMEOUT = 2500;

function improvFrame(type, data) {
  const frame = [0x49, 0x4d, 0x50, 0x52, 0x4f, 0x56, 1, type, data.length, ...data];
  frame.push(frame.reduce((sum, b) => sum + b, 0) & 0xff);
  return new Uint8Array(frame);
}

// Whether buf holds a checksummed improv frame that wanted(type, data) accepts.
function hasImprovFrame(buf, wanted) {
  for (let start = 0; start + 10 <= buf.length; start++) {
    if (buf[start] !== 0x49 || buf[start + 1] !== 0x4d || buf[start + 2] !== 0x50
      || buf[start + 3] !== 0x52 || buf[start + 4] !== 0x4f || buf[start + 5] !== 0x56) continue;
    const len = buf[start + 8];
    const end = start + 9 + len;
    if (end >= buf.length) continue;
    let sum = 0;
    for (let i = start; i < end; i++) sum += buf[i];
    if ((sum & 0xff) === buf[end] && wanted(buf[start + 7], buf.slice(start + 9, end))) return true;
  }
  return false;
}

// Opens the port, holds IO0 low and asks. Resolves to 'restarting' (acked:
// the chip comes back in the bootloader, IO0 still held), 'refused' (an improv
// error: firmware without the command) or 'silent'. The port stays open.
async function askForBootloader(transport) {
  const port = transport.device;
  await transport.connect(115200);
  await transport.setDTR(true);
  await transport.setRTS(false);

  const request = improvFrame(IMPROV_TYPE_RPC, [RPC_REBOOT_TO_BOOTLOADER, 0]);
  const reader = port.readable.getReader();
  const start = Date.now();
  let pending = null;
  let buf = new Uint8Array(0);
  let asked = 0;
  try {
    while (Date.now() - start < BOOTLOADER_ASK_TIMEOUT) {
      if (asked < BOOTLOADER_ASK_AT.length && Date.now() - start >= BOOTLOADER_ASK_AT[asked]) {
        const writer = port.writable.getWriter();
        try { await writer.write(request); } finally { writer.releaseLock(); }
        asked++;
      }
      if (!pending) pending = reader.read();
      const r = await Promise.race([pending, sleep(50)]);
      if (!r) continue;
      pending = null;
      if (r.done) break;
      const next = new Uint8Array(buf.length + r.value.length);
      next.set(buf);
      next.set(r.value, buf.length);
      buf = next;
      if (hasImprovFrame(buf, (type, data) => type === IMPROV_TYPE_RPC_RESPONSE
        && data[0] === RPC_REBOOT_TO_BOOTLOADER)) return 'restarting';
      if (hasImprovFrame(buf, (type, data) => type === IMPROV_TYPE_ERROR_STATE
        && data[0] === IMPROV_ERROR_UNKNOWN_RPC)) return 'refused';
    }
    return 'silent';
  } finally {
    try { await reader.cancel(); } catch {}
    try { reader.releaseLock(); } catch {}
  }
}

// Into the bootloader for an update: through the firmware when it can, else
// through esptool-js's reset on the same port. Resolves to the flash ID.
async function connectForUpdate(esploader) {
  let answer = 'silent';
  try {
    answer = await askForBootloader(esploader.transport);
  } catch (err) {
    answer = `error: ${errText(err)}`;
  }
  console.info(`flasher: asked the firmware for the bootloader: ${answer}`);
  if (answer === 'restarting') {
    try {
      return await syncAfterRestart(esploader);
    } catch (err) {
      console.info(`flasher: ${errText(err)}; trying the reset circuit`);
    }
  }
  return connect(esploader);
}

// ---- Firmware ---------------------------------------------------------------

// Download the build for the connected chip and write it.
async function writeFirmware(esploader, { manifestUrl, manifest, resetSettings, eraseAll, onProgress }) {
  const chipFamily = esploader.chip.CHIP_NAME;
  const build = manifest.builds.find((b) => b.chipFamily === chipFamily);
  if (!build) throw new FlashError('unsupported', chipFamily);

  onProgress({ stage: 'downloading' });
  const fileArray = [];
  for (const part of build.parts) {
    const url = new URL(part.path, manifestUrl).toString();
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) throw new FlashError('download', `${part.path}: HTTP ${resp.status}`);
    fileArray.push({ data: new Uint8Array(await resp.arrayBuffer()), address: part.offset });
  }

  const settings = manifest.settings_partition;
  if (resetSettings && settings) {
    // Writing 0xFF over the whole NVS partition is what an erase leaves
    // behind; the firmware then starts with factory defaults.
    fileArray.push({ data: new Uint8Array(settings.size).fill(0xff), address: settings.offset });
  }
  fileArray.sort((a, b) => a.address - b.address);

  if (eraseAll) {
    onProgress({ stage: 'erasing' });
    try {
      await esploader.eraseFlash();
    } catch (err) {
      throw new FlashError('write', errText(err));
    }
  }

  const totalSize = fileArray.reduce((sum, f) => sum + f.data.length, 0);
  let doneSize = 0;
  onProgress({ stage: 'writing', percent: 0 });
  try {
    await esploader.writeFlash({
      fileArray,
      flashSize: 'keep',
      flashMode: 'keep',
      flashFreq: 'keep',
      eraseAll: false,
      compress: true,
      reportProgress: (fileIndex, written, total) => {
        const partDone = (written / total) * fileArray[fileIndex].data.length;
        if (written === total) {
          doneSize += partDone;
          return;
        }
        onProgress({ stage: 'writing', percent: Math.floor(((doneSize + partDone) / totalSize) * 100) });
      },
    });
  } catch (err) {
    throw new FlashError('write', errText(err));
  }
  onProgress({ stage: 'writing', percent: 100 });
  onProgress({ stage: 'restarting' });
}

// ---- Flash voltage eFuse (Switch Controller) -------------------------------
//
// GPIO12 (MTDI) is a strapping pin: high at reset makes the ESP32 feed its
// flash 1.8 V. The Switch Controller senses USB power on GPIO12, so with a
// cable in, its 3.3 V flash gets 1.8 V and doesn't answer, until three BLOCK0
// eFuses fix the voltage at 3.3 V for good. This is the same burn as
//   espefuse --chip esp32 set_flash_voltage 3.3V
// following esptool 5.x (espefuse/efuse/esp32: mem_definition.py, fields.py
// write_efuses() and efuse_read()).

const EFUSE = {
  RDATA0: 0x3ff5a000,   // BLOCK0 word 0: WR_DIS in bits 15:0
  RDATA4: 0x3ff5a010,   // BLOCK0 word 4: XPD_SDIO_REG/TIEH/FORCE in bits 14/15/16
  WDATA0: 0x3ff5a01c,   // BLOCK0 write registers, 7 words
  CLK: 0x3ff5a0f8,      // CLK_SEL0 in 7:0, CLK_SEL1 in 15:8
  CONF: 0x3ff5a0fc,
  CMD: 0x3ff5a104,
  DAC_CONF: 0x3ff5a118, // DAC_CLK_DIV in 7:0
};
const EFUSE_CONF_WRITE = 0x5a5a;
const EFUSE_CONF_READ = 0x5aa5;
const EFUSE_CMD_WRITE = 0x2;
const EFUSE_CMD_READ = 0x1;
const BLOCK0_WORDS = 7;

const XPD_SDIO_REG = 1 << 14;   // internal flash regulator on
const XPD_SDIO_TIEH = 1 << 15;  // ... at 3.3 V
const XPD_SDIO_FORCE = 1 << 16; // ignore GPIO12 at reset
const SDIO_3V3 = XPD_SDIO_REG | XPD_SDIO_TIEH | XPD_SDIO_FORCE;
const WR_DIS_SDIO = 1 << 5;     // write-protects the three bits above

// eFuse controller timing per APB clock (= crystal while the ROM/stub runs),
// from the TRM via espefuse: [clk_sel0, clk_sel1, dac_clk_div]
const EFUSE_CLK_SETTINGS = { 26: [250, 255, 52], 40: [160, 255, 80] };

async function readReg(loader, addr) {
  return (await loader.readReg(addr)) >>> 0;
}

async function waitEfuseIdle(loader) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if ((await readReg(loader, EFUSE.CMD)) === 0) return;
  }
  throw new FlashError('efuse', 'eFuse controller did not finish');
}

async function burnSdio3v3(loader, word4) {
  const xtal = await loader.chip.getCrystalFreq(loader);
  const timing = EFUSE_CLK_SETTINGS[xtal];
  if (!timing) throw new FlashError('efuse', `unsupported crystal ${xtal} MHz`);
  const [clkSel0, clkSel1, dacClkDiv] = timing;

  const dac = await readReg(loader, EFUSE.DAC_CONF);
  await loader.writeReg(EFUSE.DAC_CONF, ((dac & ~0xff) | dacClkDiv) >>> 0);
  const clk = await readReg(loader, EFUSE.CLK);
  await loader.writeReg(EFUSE.CLK, ((clk & ~0xffff) | clkSel0 | (clkSel1 << 8)) >>> 0);

  // Only the bits still at 0; everything else in BLOCK0 is written as 0,
  // which leaves it as it is.
  for (let i = 0; i < BLOCK0_WORDS; i++) {
    await loader.writeReg(EFUSE.WDATA0 + 4 * i, i === 4 ? (SDIO_3V3 & ~word4) >>> 0 : 0);
  }
  await loader.writeReg(EFUSE.CONF, EFUSE_CONF_WRITE);
  await loader.writeReg(EFUSE.CMD, EFUSE_CMD_WRITE);

  // Refresh the read registers from the eFuses.
  await waitEfuseIdle(loader);
  await loader.writeReg(EFUSE.CONF, EFUSE_CONF_READ);
  await loader.writeReg(EFUSE.CMD, EFUSE_CMD_READ);
  await waitEfuseIdle(loader);

  // Leave nothing in the write registers for a later program command.
  for (let i = 0; i < BLOCK0_WORDS; i++) {
    await loader.writeReg(EFUSE.WDATA0 + 4 * i, 0);
  }
}

// Whether the flash is silent because its voltage is still left to GPIO12.
// Resolves to { result, detail, word4 }, result one of:
//   'ok'       the flash answers, nothing to fix
//   'fixable'  ESP32, flash silent, voltage left to GPIO12, eFuses writable
//   'other'    the flash is silent for another reason; detail says what
async function inspectFlashVoltage(esploader, flashId) {
  const chip = esploader.chip.CHIP_NAME;
  if (chip !== 'ESP32') return { result: 'other', detail: `chip ${chip}` };
  if (!isSilentFlash(flashId)) return { result: 'ok', detail: `flash ID ${hex(flashId, 6)}` };

  const word0 = await readReg(esploader, EFUSE.RDATA0);
  const word4 = await readReg(esploader, EFUSE.RDATA4);
  const detail = `flash ID ${hex(flashId, 6)}, eFuse BLK0 w0 ${hex(word0)} w4 ${hex(word4)}`;
  if (word4 & XPD_SDIO_FORCE) {
    const set = !(word4 & XPD_SDIO_REG) ? 'regulator off' : (word4 & XPD_SDIO_TIEH) ? '3.3 V' : '1.8 V';
    return { result: 'other', detail: `${detail}; VDD_SDIO already set by eFuse to ${set}` };
  }
  if (word0 & WR_DIS_SDIO) return { result: 'other', detail: `${detail}; VDD_SDIO eFuses write-protected` };
  return { result: 'fixable', detail, word4 };
}

// Only looks: resolves to inspectFlashVoltage()'s { result, detail }.
export async function checkFlashVoltage({ port }) {
  const { transport, esploader } = newLoader(port);
  try {
    const flashId = await connect(esploader);
    const { result, detail } = await inspectFlashVoltage(esploader, flashId);
    return { result, detail };
  } finally {
    await finish(transport, esploader);
  }
}

// A new Switch Controller in one go: burn the flash voltage eFuse, restart
// straight into the bootloader with the new voltage, erase what the module
// came with and install our firmware. The checks run again first, so nothing
// is burned on a board that doesn't need it. Restarting through the reset
// circuit instead would start the module's factory program (ESP-AT), which
// the page can then hardly get back out of (see restartIntoDownload()).
// Resolves to { result, detail }: 'installed', or inspectFlashVoltage()'s
// 'ok' / 'other' when there was nothing to burn (nothing written then).
// onProgress stages: 'connecting' | 'fixing' | then installFirmware()'s.
export async function fixFlashVoltageAndInstall({ port, manifestUrl, manifest, onProgress = () => {} }) {
  const { transport, esploader } = newLoader(port);
  try {
    onProgress({ stage: 'connecting' });
    const flashId = await connect(esploader);
    const found = await inspectFlashVoltage(esploader, flashId);
    if (found.result !== 'fixable') return { result: found.result, detail: found.detail };

    onProgress({ stage: 'fixing' });
    try {
      await burnSdio3v3(esploader, found.word4);
    } catch (err) {
      throw err instanceof FlashError ? err : new FlashError('efuse', errText(err));
    }
    const word4 = await readReg(esploader, EFUSE.RDATA4);
    if ((word4 & SDIO_3V3) !== SDIO_3V3) {
      throw new FlashError('efuse', `eFuse BLK0 w4 reads ${hex(word4)} after the burn`);
    }
    const burned = `eFuse BLK0 w4 ${hex(found.word4)} -> ${hex(word4)}`;

    const newId = await restartIntoDownload(esploader);
    if (isSilentFlash(newId)) {
      throw new FlashError('flashUnreadable', `${burned}; flash ID still ${hex(newId, 6)} after the restart`);
    }
    await writeFirmware(esploader, { manifestUrl, manifest, resetSettings: false, eraseAll: true, onProgress });
    return { result: 'installed', detail: `${burned}; flash ID ${hex(newId, 6)}` };
  } finally {
    await finish(transport, esploader);
  }
}

// port:           a closed SerialPort
// manifestUrl:    URL of manifest.json (part paths are relative to it)
// manifest:       the parsed manifest
// resetSettings:  true also erases the settings partition
//                 (manifest.settings_partition = { offset, size })
// eraseAll:       true erases the whole flash first (first install over
//                 someone else's firmware)
// onProgress:     ({ stage, percent }) with stage one of
//                 'connecting' | 'downloading' | 'erasing' | 'writing' | 'restarting'
export async function installFirmware({ port, manifestUrl, manifest, resetSettings, eraseAll = false, onProgress = () => {} }) {
  const { transport, esploader } = newLoader(port);
  try {
    onProgress({ stage: 'connecting' });
    const flashId = await connectForUpdate(esploader);
    // A flash chip that doesn't answer reads back as all ones (or zeros).
    // On the Switch Controller this happens when GPIO12 is high at reset
    // (it senses USB power), which selects 1.8 V for a 3.3 V flash, until
    // the VDD_SDIO eFuse is burned. Writing would fail, so stop here.
    if (isSilentFlash(flashId)) {
      throw new FlashError('flashUnreadable', `flash ID ${hex(flashId, 6)}`);
    }
    await writeFirmware(esploader, { manifestUrl, manifest, resetSettings, eraseAll, onProgress });
  } finally {
    await finish(transport, esploader);
  }
}
