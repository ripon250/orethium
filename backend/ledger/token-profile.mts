// Signed, self-contained local token artwork. No network access, filesystem
// references, HTML, SVG, executable fields or mutable metadata endpoint.
const prefix = 'data:image/webp;base64,';
const artwork = {
  logo: {bytes: 24 * 1024, width: 512, height: 512},
  banner: {bytes: 72 * 1024, width: 1600, height: 900},
};
const links = {
  website: [],
  x: ['x.com', 'twitter.com'],
  telegram: ['t.me', 'telegram.me'],
  discord: ['discord.gg', 'discord.com'],
};

function check(ok:unknown, reason:string) {
  if (!ok) throw Error(reason);
}

function checkLink(field:keyof typeof links, value:string) {
  const invalid = 'Invalid HTTPS ' + field + ' link';
  // ASCII domain names with no credentials, ports, literal IPs or separators
  // that could be parsed differently in browser and validator URL handlers.
  check(value.length <= 240 && /^https:\/\/[!-~]+$/u.test(value) &&
    !/["'<>\\\x60]/u.test(value) && !/%(?![a-f\d]{2})/i.test(value), invalid);
  const host = value.slice(8).split(/[/?#]/, 1)[0].toLowerCase();
  const labels = host.split('.');
  check(labels.length >= 2 && /^[a-z]{2,63}$/.test(labels.at(-1)!) &&
    labels.every(x => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(x)), invalid);
  let url;
  try { url = new URL(value); } catch { throw Error(invalid); }
  check(url.hostname === host && !url.port && !url.username && !url.password, invalid);
  const allowed:string[] = links[field];
  if (allowed.length) {
    check(allowed.includes(host.replace(/^www\./, '')) && /^\/[^/]+/.test(url.pathname),
      'Use an HTTPS ' + field + ' profile or invite link');
  }
}

// Bound decoding work and check the container, image headers and dimensions.
// Pixel decoding belongs in the client. A conforming header alone cannot
// guarantee that a browser will successfully display every compressed pixel.
function checkImage(field:keyof typeof artwork, value:string) {
  const limit = artwork[field];
  const invalid = 'Use a single static WebP ' + field + ' within the image limits';
  check(value.startsWith(prefix) && value.length <= prefix.length + 4 * limit.bytes / 3, invalid);
  const data = value.slice(prefix.length);
  const file = Buffer.from(data, 'base64');
  check(file.length >= 26 && file.length <= limit.bytes && file.toString('base64') === data &&
    file.toString('latin1', 0, 4) === 'RIFF' && file.readUInt32LE(4) === file.length - 8 &&
    file.toString('latin1', 8, 12) === 'WEBP', invalid);

  let offset = 12;
  const tag = () => file.toString('latin1', offset, offset + 4);
  function readChunk(name:string) {
    check(offset + 8 <= file.length && tag() === name, invalid);
    const size = file.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size & 1);
    check(size && offset <= file.length && (!(size & 1) || file[offset - 1] === 0), invalid);
    return file.subarray(start, start + size);
  }
  let canvasWidth, canvasHeight, alpha = false;
  if (tag() === 'VP8X') {
    const ext = readChunk('VP8X');
    // Chrome canvas normally embeds an ICC color profile. Forbid animation,
    // EXIF, XMP, unknown chunks, duplicate frames and all reserved flags.
    check(ext.length === 10 && !(ext.readUInt32LE(0) & ~0x30), invalid);
    canvasWidth = 1 + ext.readUIntLE(4, 3);
    canvasHeight = 1 + ext.readUIntLE(7, 3);
    if (ext[0] & 0x20) {
      const color = readChunk('ICCP');
      check(color.length >= 128 && color.length <= 4096 && color.readUInt32BE() === color.length &&
        color.toString('latin1', 36, 40) === 'acsp', invalid);
    }
    alpha = !!(ext[0] & 0x10);
  }

  let width, height;
  if (tag() === 'VP8L') {
    const frame = readChunk('VP8L');
    check(frame.length > 5 && frame[0] === 0x2f && !(frame[4] & 0xe0), invalid);
    const bits = frame.readUInt32LE(1);
    width = 1 + (bits & 0x3fff);
    height = 1 + ((bits >>> 14) & 0x3fff);
  } else {
    if (alpha) {
      const mask = readChunk('ALPH');
      check(mask.length >= 2 && !(mask[0] & 0xe2), invalid);
    }
    const frame = readChunk('VP8 ');
    check(frame.length > 10 && (frame[0] & 0x19) === 0x10 &&
      frame.readUIntBE(3, 3) === 0x9d012a && (frame.readUIntLE(0, 3) >>> 5) < frame.length - 10, invalid);
    width = frame.readUInt16LE(6);
    height = frame.readUInt16LE(8);
  }
  check(offset === file.length && (!canvasWidth || (canvasWidth === width && canvasHeight === height)) &&
    width > 0 && height > 0 && width <= limit.width && height <= limit.height, invalid);
}

export function tokenProfile(profile:Record<string,string> = {}) {
  check(profile && Object.getPrototypeOf(profile) === Object.prototype, 'Invalid token profile');
  const result: Record<string,string> = {};
  for (const [field, value] of Object.entries<string>(profile)) {
    check(typeof value === 'string', 'Invalid token profile value');
    if (field === 'description') {
      check(value.length <= 280 && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.replaceAll('\n', '')),
        'Use plain text up to 280 characters for the description');
    } else if (Object.hasOwn(links, field)) {
      if (value) checkLink(field as keyof typeof links, value);
    } else if (Object.hasOwn(artwork, field)) {
      if (value) checkImage(field as keyof typeof artwork, value);
    } else {
      throw Error('Unexpected token profile field');
    }
    if (value) result[field] = value;
  }
  return result;
}

export function feeRate(bps = 0) {
  check(Number.isSafeInteger(bps) && bps >= 0 && bps <= 500,
    'Creator fee must be between 0 and 500 whole basis points');
  return bps;
}
