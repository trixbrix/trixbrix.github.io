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

async function hardReset(transport, esploader) {
  await transport.setRTS(true);
  await sleep(100);
  await esploader.after();
}

function newLoader(port) {
  const transport = new Transport(port);
  const esploader = new ESPLoader({ transport, baudrate: 115200, enableTracing: false });
  return { transport, esploader };
}

const errText = (err) => (err && err.message ? err.message : String(err));
const hex = (n, width = 8) => `0x${(n >>> 0).toString(16).padStart(width, '0')}`;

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

// Looks at (burn = false) or fixes (burn = true) a controller whose flash
// doesn't answer because its voltage is still left to GPIO12.
// Resolves to { result, detail }, result one of:
//   'ok'       the flash answers, nothing to fix
//   'fixable'  ESP32, flash silent, voltage left to GPIO12, eFuses writable
//   'other'    the flash is silent for another reason; detail says what
//   'burned'   (burn = true) the eFuses now read 3.3 V
// The checks run again before a burn, so nothing is burned on a board that
// doesn't need it. The chip is reset afterwards; the new voltage applies
// from that reset on.
export async function flashVoltageFix({ port, burn = false }) {
  const { transport, esploader } = newLoader(port);

  try {
    try {
      await esploader.main();
    } catch (err) {
      throw new FlashError('connect', errText(err));
    }
    const chip = esploader.chip.CHIP_NAME;
    if (chip !== 'ESP32') return { result: 'other', detail: `chip ${chip}` };

    const flashId = (await esploader.readFlashId()) & 0xffffff;
    if (flashId !== 0xffffff && flashId !== 0) return { result: 'ok', detail: `flash ID ${hex(flashId, 6)}` };

    const word0 = await readReg(esploader, EFUSE.RDATA0);
    const word4 = await readReg(esploader, EFUSE.RDATA4);
    const detail = `flash ID ${hex(flashId, 6)}, eFuse BLK0 w0 ${hex(word0)} w4 ${hex(word4)}`;
    if (word4 & XPD_SDIO_FORCE) {
      const set = !(word4 & XPD_SDIO_REG) ? 'regulator off' : (word4 & XPD_SDIO_TIEH) ? '3.3 V' : '1.8 V';
      return { result: 'other', detail: `${detail}; VDD_SDIO already set by eFuse to ${set}` };
    }
    if (word0 & WR_DIS_SDIO) return { result: 'other', detail: `${detail}; VDD_SDIO eFuses write-protected` };
    if (!burn) return { result: 'fixable', detail };

    try {
      await burnSdio3v3(esploader, word4);
    } catch (err) {
      throw err instanceof FlashError ? err : new FlashError('efuse', errText(err));
    }
    const after = await readReg(esploader, EFUSE.RDATA4);
    if ((after & SDIO_3V3) !== SDIO_3V3) {
      throw new FlashError('efuse', `eFuse BLK0 w4 reads ${hex(after)} after the burn`);
    }
    return { result: 'burned', detail: `eFuse BLK0 w4 ${hex(word4)} -> ${hex(after)}` };
  } finally {
    try { await hardReset(transport, esploader); } catch {}
    try { await transport.disconnect(); } catch {}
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
    let flashId;
    try {
      await esploader.main();
      flashId = (await esploader.readFlashId()) & 0xffffff;
    } catch (err) {
      throw new FlashError('connect', err && err.message ? err.message : String(err));
    }
    // A flash chip that doesn't answer reads back as all ones (or zeros).
    // On the Switch Controller this happens when GPIO12 is high at reset
    // (it senses USB power), which selects 1.8 V for a 3.3 V flash, until
    // the VDD_SDIO eFuse is burned. Writing would fail, so stop here.
    if (flashId === 0xffffff || flashId === 0) {
      throw new FlashError('flashUnreadable', `flash ID 0x${flashId.toString(16).padStart(6, '0')}`);
    }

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
        throw new FlashError('write', err && err.message ? err.message : String(err));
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
      throw new FlashError('write', err && err.message ? err.message : String(err));
    }
    onProgress({ stage: 'writing', percent: 100 });

    onProgress({ stage: 'restarting' });
  } finally {
    // Always leave the chip running its firmware, even after a failed connect
    // left it half-way into the bootloader (esp-web-tools does the same).
    try { await hardReset(transport, esploader); } catch {}
    try { await transport.disconnect(); } catch {}
  }
}
