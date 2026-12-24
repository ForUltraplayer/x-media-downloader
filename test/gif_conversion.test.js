/**
 * @file gif_conversion.test.js
 * @brief Regression tests for GIF palette quantization, LUT lookup sentinel, LZW encoding, and midpoint frame seeking.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ENCODER_PATH = path.join(ROOT, 'lib', 'gif_encoder.js');
const ENCODER_SRC = fs.readFileSync(ENCODER_PATH, 'utf8');
const OFFSCREEN_SRC = fs.readFileSync(path.join(ROOT, 'offscreen.js'), 'utf8');
const GifEncoder = require(ENCODER_PATH);

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBgImage(width, height, bgRatio, bgRgb, seed = 7) {
  const rand = seededRandom(seed);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const cut = Math.floor(width * height * bgRatio);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (i < cut) {
      rgba[o] = bgRgb[0];
      rgba[o + 1] = bgRgb[1];
      rgba[o + 2] = bgRgb[2];
    } else {
      rgba[o] = Math.floor(40 + rand() * 200);
      rgba[o + 1] = Math.floor(40 + rand() * 200);
      rgba[o + 2] = Math.floor(40 + rand() * 200);
    }
    rgba[o + 3] = 255;
  }
  return rgba;
}

function decodeLzw(minCodeSize, data, pixelCount) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let bitPos = 0;
  let codeSize = minCodeSize + 1;
  let table = [];
  let prev = null;
  const output = new Uint8Array(pixelCount);
  let outPos = 0;

  const reset = () => {
    table = Array.from({ length: eoiCode + 1 }, (_, i) => (i < clearCode ? [i] : []));
    codeSize = minCodeSize + 1;
    prev = null;
  };

  const readCode = () => {
    let code = 0;
    for (let i = 0; i < codeSize; i++) {
      const byteIdx = bitPos >> 3;
      const bitIdx = bitPos & 7;
      if (byteIdx >= data.length) return eoiCode;
      code |= ((data[byteIdx] >> bitIdx) & 1) << i;
      bitPos += 1;
    }
    return code;
  };

  reset();
  while (outPos <= pixelCount) {
    const code = readCode();
    if (code === eoiCode) break;
    if (code === clearCode) {
      reset();
      continue;
    }
    let entry;
    if (code < table.length) {
      entry = table[code];
    } else if (code === table.length && prev !== null) {
      entry = prev.concat(prev[0]);
    } else {
      throw new Error(`Invalid LZW code ${code} (table size ${table.length})`);
    }
    for (let i = 0; i < entry.length; i++) {
      assert.ok(outPos < pixelCount, 'Decoded pixels exceeded frame size');
      output[outPos++] = entry[i];
    }
    if (prev !== null && table.length < 4096) {
      table.push(prev.concat(entry[0]));
      if (table.length >= (1 << codeSize) && codeSize < 12) {
        codeSize += 1;
      }
    }
    prev = entry;
  }

  assert.equal(outPos, pixelCount, 'Decoded pixel count mismatch');
  return output;
}

function decodeGif(bytes) {
  const header = Buffer.from(bytes.subarray(0, 6)).toString('ascii');
  assert.equal(header, 'GIF89a');
  const readShort = (pos) => bytes[pos] | (bytes[pos + 1] << 8);
  const width = readShort(6);
  const height = readShort(8);
  const packed = bytes[10];
  let pos = 13;
  if (packed & 0x80) {
    pos += 3 * (1 << ((packed & 7) + 1));
  }

  const frames = [];
  let delayCs = 0;
  let sawTrailer = false;

  while (pos < bytes.length) {
    const block = bytes[pos++];
    if (block === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (block === 0x21) {
      const label = bytes[pos++];
      if (label === 0xf9) {
        assert.equal(bytes[pos], 4);
        delayCs = readShort(pos + 2);
        pos += 6;
      } else {
        while (pos < bytes.length) {
          const size = bytes[pos++];
          if (size === 0) break;
          pos += size;
        }
      }
      continue;
    }
    if (block === 0x2c) {
      const fw = readShort(pos + 4);
      const fh = readShort(pos + 6);
      const imgPacked = bytes[pos + 8];
      pos += 9;
      let palette = null;
      if (imgPacked & 0x80) {
        const count = 1 << ((imgPacked & 7) + 1);
        palette = bytes.slice(pos, pos + count * 3);
        pos += count * 3;
      }
      const minCodeSize = bytes[pos++];
      const chunks = [];
      let total = 0;
      while (pos < bytes.length) {
        const size = bytes[pos++];
        if (size === 0) break;
        chunks.push(bytes.subarray(pos, pos + size));
        total += size;
        pos += size;
      }
      const compressed = new Uint8Array(total);
      let off = 0;
      chunks.forEach((chunk) => {
        compressed.set(chunk, off);
        off += chunk.length;
      });
      const indices = decodeLzw(minCodeSize, compressed, fw * fh);
      frames.push({ width: fw, height: fh, delayCs, palette, indices });
      delayCs = 0;
      continue;
    }
    throw new Error(`Unexpected GIF block 0x${block.toString(16)}`);
  }

  assert.equal(sawTrailer, true, 'Missing GIF trailer 0x3b');
  assert.equal(pos, bytes.length, 'Unexpected bytes after GIF trailer');
  return { width, height, frames };
}

function encodeOne(rgba, width, height) {
  const encoder = new GifEncoder(width, height);
  encoder.addFrame(rgba, 7);
  return decodeGif(encoder.finish());
}

function pixelRgb(frame, idx) {
  const p = frame.indices[idx] * 3;
  return [frame.palette[p], frame.palette[p + 1], frame.palette[p + 2]];
}

function colorError(rgba, frame, startIdx) {
  let sum = 0;
  let count = 0;
  for (let i = startIdx; i < frame.indices.length; i++) {
    const [pr, pg, pb] = pixelRgb(frame, i);
    const o = i * 4;
    sum += Math.hypot(rgba[o] - pr, rgba[o + 1] - pg, rgba[o + 2] - pb);
    count += 1;
  }
  return sum / count;
}

function maxUsedChannelGap(frame) {
  const used = new Set(frame.indices);
  const colors = [...used].map((idx) => [
    frame.palette[idx * 3],
    frame.palette[idx * 3 + 1],
    frame.palette[idx * 3 + 2]
  ]);
  let maxGap = 0;
  for (let ch = 0; ch < 3; ch++) {
    const values = [...new Set(colors.map((c) => c[ch]))].sort((a, b) => a - b);
    for (let i = 1; i < values.length; i++) {
      maxGap = Math.max(maxGap, values[i] - values[i - 1]);
    }
  }
  return maxGap;
}

function runOffscreenWithMockVideo({ duration, framePts, frameColors }) {
  const seekTimes = [];
  let listener = null;
  let currentTime = 0;
  const videoListeners = new Map();
  const width = 4;
  const height = 4;

  const fire = (eventName) => {
    const handlers = videoListeners.get(eventName) || [];
    videoListeners.set(eventName, []);
    handlers.forEach((fn) => fn());
  };

  const makeSolidFrame = (rgb) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      data[i * 4] = rgb[0];
      data[i * 4 + 1] = rgb[1];
      data[i * 4 + 2] = rgb[2];
      data[i * 4 + 3] = 255;
    }
    return data;
  };

  // Mimic PTS boundary clamping where seeking strictly below a frame PTS (with float jitter) picks the previous frame.
  const pickFrameIndex = (t) => {
    const eps = 1e-9;
    let picked = 0;
    for (let i = 0; i < framePts.length; i++) {
      if (t + eps > framePts[i]) picked = i;
    }
    return picked;
  };

  const video = {
    videoWidth: width,
    videoHeight: height,
    duration,
    muted: false,
    playsInline: false,
    preload: '',
    addEventListener(name, fn) {
      const list = videoListeners.get(name) || [];
      list.push(fn);
      videoListeners.set(name, list);
    },
    removeEventListener(name, fn) {
      const list = (videoListeners.get(name) || []).filter((item) => item !== fn);
      videoListeners.set(name, list);
    },
    set src(_val) {
      queueMicrotask(() => fire('loadedmetadata'));
    },
    get currentTime() {
      return currentTime;
    },
    set currentTime(val) {
      currentTime = val;
      seekTimes.push(val);
      queueMicrotask(() => fire('seeked'));
    },
    removeAttribute() {},
    load() {}
  };

  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage() {},
        getImageData() {
          const idx = pickFrameIndex(currentTime);
          return { data: makeSolidFrame(frameColors[idx]) };
        }
      };
    }
  };

  const context = vm.createContext({
    window: {},
    URL: {
      createObjectURL: () => 'blob:mock',
      revokeObjectURL() {}
    },
    Blob: class MockBlob {
      constructor(parts) {
        this.bytes = new Uint8Array(parts[0]);
      }
    },
    FileReader: class MockFileReader {
      readAsDataURL(blob) {
        this.result = `data:image/gif;base64,${Buffer.from(blob.bytes).toString('base64')}`;
        this.onload();
      }
    },
    AbortSignal: { timeout: () => undefined },
    fetch: async () => ({ ok: true, blob: async () => ({}) }),
    document: {
      createElement: (tag) => (tag === 'video' ? video : canvas)
    },
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { listener = fn; } },
        sendMessage: async () => ({})
      }
    },
    console: { ...console, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });

  vm.runInContext(ENCODER_SRC, context, { filename: 'lib/gif_encoder.js' });
  vm.runInContext(OFFSCREEN_SRC, context, { filename: 'offscreen.js' });

  return new Promise((resolve, reject) => {
    const handled = listener({ type: 'CONVERT_MP4_TO_GIF', mp4Url: 'https://video.twimg.com/tweet_video/mock.mp4' }, {}, (res) => {
      if (!res?.ok) return reject(new Error(res?.error || 'Conversion failed'));
      const bytes = new Uint8Array(Buffer.from(res.dataUrl.split(',')[1], 'base64'));
      resolve({ seekTimes, decoded: decodeGif(bytes) });
    });
    assert.equal(handled, true);
  });
}

test('white background 85%: preserves white background, foreground colors, and palette continuity', () => {
  const rgba = makeBgImage(280, 280, 0.85, [255, 255, 255]);
  const { frames: [frame] } = encodeOne(rgba, 280, 280);
  assert.deepEqual(pixelRgb(frame, 0), [255, 255, 255]);
  assert.ok(colorError(rgba, frame, Math.ceil(280 * 280 * 0.85)) < 20);
  assert.ok(maxUsedChannelGap(frame) < 30);
});

test('white background 35%: preserves white background and foreground accuracy', () => {
  const rgba = makeBgImage(280, 280, 0.35, [255, 255, 255]);
  const { frames: [frame] } = encodeOne(rgba, 280, 280);
  assert.deepEqual(pixelRgb(frame, 0), [255, 255, 255]);
  assert.ok(colorError(rgba, frame, Math.ceil(280 * 280 * 0.35)) < 20);
});

test('midgray background 70%: keeps exact 8-bit gray background and foreground colors', () => {
  const rgba = makeBgImage(280, 280, 0.7, [180, 180, 180]);
  const { frames: [frame] } = encodeOne(rgba, 280, 280);
  assert.deepEqual(pixelRgb(frame, 0), [180, 180, 180]);
  assert.ok(colorError(rgba, frame, Math.ceil(280 * 280 * 0.7)) < 20);
});

test('near-white background across frames: keeps background luminance stable without 5-bit bias', () => {
  const encoder = new GifEncoder(200, 200);
  const bg = [253, 251, 252];
  const inputs = Array.from({ length: 6 }, (_, f) => makeBgImage(200, 200, 0.8, bg, 100 + f));
  inputs.forEach((buf) => encoder.addFrame(buf, 7));
  const { frames } = decodeGif(encoder.finish());
  const lumas = frames.map((frame) => {
    const [r, g, b] = pixelRgb(frame, 0);
    assert.ok(Math.hypot(r - bg[0], g - bg[1], b - bg[2]) < 1.5, `background shifted to ${r},${g},${b}`);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  });
  assert.ok(Math.max(...lumas) - Math.min(...lumas) < 1.0);
});

test('black background 85%: control case remains accurate', () => {
  const rgba = makeBgImage(280, 280, 0.85, [0, 0, 0]);
  const { frames: [frame] } = encodeOne(rgba, 280, 280);
  assert.deepEqual(pixelRgb(frame, 0), [0, 0, 0]);
  assert.ok(colorError(rgba, frame, Math.ceil(280 * 280 * 0.85)) < 20);
});

test('256-bucket image and LUT sentinel: avoids colliding with palette index 255', () => {
  assert.equal(ENCODER_SRC.includes('lut.fill(255)'), false);
  const width = 64;
  const height = 64;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const colors = [];
  for (let r = 0; r < 8; r++) {
    for (let g = 0; g < 8; g++) {
      for (let b = 0; b < 4; b++) {
        colors.push([r * 32 + 12, g * 32 + 12, b * 64 + 28]);
      }
    }
  }
  for (let i = 0; i < width * height; i++) {
    const c = colors[i % 256];
    rgba[i * 4] = c[0];
    rgba[i * 4 + 1] = c[1];
    rgba[i * 4 + 2] = c[2];
    rgba[i * 4 + 3] = 255;
  }
  const { frames: [frame] } = encodeOne(rgba, width, height);
  assert.equal(new Set(frame.indices).size, 256);
  assert.ok(colorError(rgba, frame, 0) < 1.0);
});

test('high-entropy noise: LZW resets decode cleanly with valid GIF89a trailer', () => {
  const rand = seededRandom(99);
  const width = 180;
  const height = 180;
  const encoder = new GifEncoder(width, height);
  for (let f = 0; f < 2; f++) {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = Math.floor(rand() * 256);
      rgba[i + 1] = Math.floor(rand() * 256);
      rgba[i + 2] = Math.floor(rand() * 256);
      rgba[i + 3] = 255;
    }
    encoder.addFrame(rgba, 7);
  }
  const decoded = decodeGif(encoder.finish());
  assert.equal(decoded.frames.length, 2);
});

test('offscreen midpoint seek: captures all 8 frames without boundary duplication', async () => {
  const framePts = Array.from({ length: 8 }, (_, i) => i / 15);
  const frameColors = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 0],
    [255, 0, 255],
    [0, 255, 255],
    [255, 128, 0],
    [128, 0, 255]
  ];
  const { seekTimes, decoded } = await runOffscreenWithMockVideo({
    duration: 8 / 15,
    framePts,
    frameColors
  });
  assert.equal(decoded.frames.length, 8);
  const step = (8 / 15) / 8;
  seekTimes.forEach((t, i) => {
    assert.ok(Math.abs(t - (i + 0.5) * step) < 1e-6, `seek[${i}] was ${t}`);
  });
  const captured = decoded.frames.map((frame) => pixelRgb(frame, 0));
  assert.equal(new Set(captured.map((c) => c.join(','))).size, 8);
});

test('offscreen midpoint seek: short 0.10s clip captures both distinct colors', async () => {
  const { seekTimes, decoded } = await runOffscreenWithMockVideo({
    duration: 0.1,
    framePts: [0, 1 / 30, 2 / 30],
    frameColors: [
      [255, 0, 0],
      [255, 0, 0],
      [0, 180, 0]
    ]
  });
  assert.equal(decoded.frames.length, 2);
  assert.ok(Math.abs(seekTimes[0] - 0.025) < 1e-6);
  assert.ok(Math.abs(seekTimes[1] - 0.075) < 1e-6);
  const captured = decoded.frames.map((frame) => pixelRgb(frame, 0).join(','));
  assert.equal(new Set(captured).size, 2);
});
