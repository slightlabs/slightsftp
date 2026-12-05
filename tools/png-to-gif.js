/**
 * Turn a series of PNG screenshots into an animated GIF (the README demo).
 *
 *   const { encodeGif } = require('./png-to-gif');
 *   fs.writeFileSync('demo.gif', encodeGif([{ png, delayMs: 1500 }, ...]));
 *
 * All frames must have the same size. Each frame gets its own 256-colour palette
 * (GIF's limit), so gradients and screenshots keep their colours. Frames that are
 * identical to the previous one are merged into it (their delays add up), which
 * keeps the file small when a step is held on screen.
 */
'use strict';
const { PNG } = require('pngjs');
const { GIFEncoder, quantize, applyPalette } = require('gifenc');

/**
 * @param {{ png: Buffer, delayMs: number }[]} frames
 * @param {{ repeat?: number }} [options] repeat: 0 loops forever (default), -1 plays once
 * @returns {Buffer}
 */
function encodeGif(frames, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) throw new Error('No frames to encode');
  const decoded = frames.map((f, i) => {
    if (!(f.delayMs > 0)) throw new Error(`Frame ${i + 1}: the delay must be a positive number of milliseconds`);
    const img = PNG.sync.read(f.png);
    return { data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.length), width: img.width, height: img.height, delayMs: f.delayMs };
  });
  const { width, height } = decoded[0];
  decoded.forEach((f, i) => {
    if (f.width !== width || f.height !== height) throw new Error(`Frame ${i + 1} is ${f.width}x${f.height}, the first is ${width}x${height}`);
  });

  // merge identical consecutive frames
  const merged = [];
  for (const f of decoded) {
    const last = merged[merged.length - 1];
    if (last && Buffer.compare(Buffer.from(last.data.buffer, last.data.byteOffset, last.data.length), Buffer.from(f.data.buffer, f.data.byteOffset, f.data.length)) === 0) {
      last.delayMs += f.delayMs;
    } else {
      merged.push({ ...f });
    }
  }

  const gif = GIFEncoder();
  merged.forEach((f, i) => {
    const palette = quantize(f.data, 256, { format: 'rgb565' });
    const index = applyPalette(f.data, palette, 'rgb565');
    // GIF delays are in hundredths of a second
    gif.writeFrame(index, width, height, { palette, delay: Math.max(10, Math.round(f.delayMs / 10) * 10), repeat: i === 0 ? (options.repeat ?? 0) : undefined });
  });
  gif.finish();
  return Buffer.from(gif.bytes());
}

module.exports = { encodeGif };
