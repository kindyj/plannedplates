// Tells what kind of image a photo is, and its size in pixels, from its own
// bytes, without decoding it. It touches neither the clock nor the database.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A JPEG is a run of segments, each a marker and, for most, a length. The
// frame header (one of the SOF markers) holds the height and then the width.
function jpegSize(bytes) {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    // A marker may be padded with extra 0xFF bytes.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // Markers that stand alone, with no length.
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // The image data or its end, with no frame header before it.
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) return null;
    // C0 to CF are frame headers, except C4, C8 and CC, which are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return null;
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

// A PNG starts with its signature and then the IHDR chunk: width, then height.
function pngSize(bytes) {
  if (bytes.length < 24 || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// The type and size of a JPEG or PNG image, or null for anything else or an
// image whose size cannot be read.
export function photoFacts(bytes) {
  let type = null;
  let size = null;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    type = "image/jpeg";
    size = jpegSize(bytes);
  } else if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    type = "image/png";
    size = pngSize(bytes);
  }
  if (!size || size.width < 1 || size.height < 1) return null;
  return { type, ...size };
}
