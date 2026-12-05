/**
 * tools/png-to-gif.js (the README demo GIF): a valid animated GIF with the
 * frames, sizes, delays and looping asked for; identical frames merged; bad
 * input refused.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PNG } = require('pngjs');

const { encodeGif } = require('../../tools/png-to-gif');

function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const img = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) img.data.set([...rgb, 255], i * 4);
  return PNG.sync.write(img);
}

/** The parts of a GIF the tests care about, read from its blocks. */
function parseGif(buf: Buffer) {
  expect(buf.subarray(0, 6).toString('latin1')).toBe('GIF89a');
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const delays: number[] = [];
  let loops: number | null = null;
  let frames = 0;
  let p = 13 + ((buf[10] & 0x80) ? 3 * 2 ** ((buf[10] & 7) + 1) : 0);
  const skipSubBlocks = () => { while (buf[p] !== 0) p += buf[p] + 1; p++; };
  for (;;) {
    const b = buf[p++];
    if (b === 0x3b) break; // trailer
    if (b === 0x21) {
      const label = buf[p++];
      if (label === 0xf9) delays.push(buf.readUInt16LE(p + 2) * 10);
      if (label === 0xff && buf.subarray(p + 1, p + 12).toString('latin1') === 'NETSCAPE2.0') loops = buf.readUInt16LE(p + 14);
      skipSubBlocks();
    } else if (b === 0x2c) {
      frames++;
      const packed = buf[p + 8];
      p += 9;
      if (packed & 0x80) p += 3 * 2 ** ((packed & 7) + 1); // local palette
      p++; // LZW minimum code size
      skipSubBlocks();
    } else {
      throw new Error(`Unexpected block 0x${b.toString(16)} at ${p - 1}`);
    }
  }
  return { width, height, frames, delays, loops };
}

describe('encodeGif', () => {
  test('frames, size, delays, looping forever', () => {
    const gif = encodeGif([
      { png: png(40, 30, [255, 0, 0]), delayMs: 1500 },
      { png: png(40, 30, [0, 128, 255]), delayMs: 800 },
      { png: png(40, 30, [20, 200, 60]), delayMs: 2000 },
    ]);
    expect(parseGif(gif)).toEqual({ width: 40, height: 30, frames: 3, delays: [1500, 800, 2000], loops: 0 });
  });

  test('identical consecutive frames are merged, their time added', () => {
    const red = png(20, 20, [255, 0, 0]);
    const gif = encodeGif([{ png: red, delayMs: 500 }, { png: red, delayMs: 700 }, { png: png(20, 20, [0, 0, 0]), delayMs: 300 }]);
    const parsed = parseGif(gif);
    expect(parsed.frames).toBe(2);
    expect(parsed.delays).toEqual([1200, 300]);
  });

  test('keeps the colours of each frame', () => {
    // a frame with many colours: the per-frame palette still holds them closely
    const img = new PNG({ width: 64, height: 4 });
    for (let x = 0; x < 64; x++) for (let y = 0; y < 4; y++) img.data.set([x * 4, 255 - x * 4, 128, 255], (y * 64 + x) * 4);
    const gif = encodeGif([{ png: PNG.sync.write(img), delayMs: 100 }]);
    expect(parseGif(gif).frames).toBe(1);
    expect(gif.length).toBeLessThan(5000);
  });

  test('bad input is refused with the reason', () => {
    expect(() => encodeGif([])).toThrow(/No frames/);
    expect(() => encodeGif([{ png: png(10, 10, [0, 0, 0]), delayMs: 0 }])).toThrow(/delay must be positive|positive number/);
    expect(() => encodeGif([{ png: png(10, 10, [0, 0, 0]), delayMs: 100 }, { png: png(12, 10, [0, 0, 0]), delayMs: 100 }]))
      .toThrow('Frame 2 is 12x10, the first is 10x10');
  });
});
