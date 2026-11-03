"use strict";
const { inflateSync } = require("node:zlib");
const { fail, record, jsonCopy } = require("../topic-views/contract.cjs");
const tokenNames = ["primary", "primaryText", "surface", "background", "text", "mutedText", "border", "strongBorder", "accent", "softSurface", "insightSurface"];
const exact = (value, keys) => record(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const organization = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function logo(value) {
  if (value === "") return value;
  if (typeof value !== "string" || value.length > 349550 || !value.startsWith("data:image/png;base64,")) fail("INVALID_LOGO");
  const encoded = value.slice(22), bytes = Buffer.from(encoded, "base64");
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) fail("INVALID_LOGO");
  if (!bytes.length || bytes.length > 262144 || bytes.toString("base64") !== encoded || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) fail("INVALID_LOGO");
  let offset = 8, width, height, channels, ended = false, idat = false;
  const compressed = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) fail("INVALID_LOGO");
    const length = bytes.readUInt32BE(offset), end = offset + 12 + length;
    if (end > bytes.length) fail("INVALID_LOGO");
    const type = bytes.toString("latin1", offset + 4, offset + 8), data = bytes.subarray(offset + 8, end - 4);
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) fail("INVALID_LOGO");
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) fail("INVALID_LOGO");
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      if (!width || width > 1024 || !height || height > 1024 || data[8] !== 8 || ![2, 6].includes(data[9]) || data[10] || data[11] || data[12]) fail("INVALID_LOGO");
      channels = data[9] === 2 ? 3 : 4;
    } else if (type === "IDAT" && !ended) {
      idat = true; compressed.push(data);
    } else if (type === "IEND" && idat && length === 0 && end === bytes.length) ended = true;
    else fail("INVALID_LOGO");
    offset = end;
  }
  if (!ended) fail("INVALID_LOGO");
  const stride = width * channels + 1, expected = stride * height, input = Buffer.concat(compressed);
  let decoded;
  try {
    const result = inflateSync(input, { maxOutputLength: expected, info: true });
    if (result.engine.bytesWritten !== input.length) fail("INVALID_LOGO");
    decoded = result.buffer;
  } catch { fail("INVALID_LOGO"); }
  if (decoded.length !== expected) fail("INVALID_LOGO");
  for (let row = 0; row < height; row++) if (decoded[row * stride] > 4) fail("INVALID_LOGO");
  return value;
}
function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((n) => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
  return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const tint = (fg, bg, alpha) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(fg.slice(i, i + 2), 16) * alpha + parseInt(bg.slice(i, i + 2), 16) * (1 - alpha)).toString(16).padStart(2, "0")).join("");
function designCopy(value) {
  const d = jsonCopy(value);
  if (!exact(d, ["name", "subtitle", "font", "tokens", "logo"]) || !["system", "humanist", "serif"].includes(d.font) || !exact(d.tokens, tokenNames)) fail("INVALID_DESIGN");
  for (const [key, max] of [["name", 100], ["subtitle", 160]]) {
    if (typeof d[key] !== "string" || (key === "name" && !d[key].trim()) || d[key].length > max || /[<>\x00-\x1f]/.test(d[key])) fail("INVALID_DESIGN");
    d[key] = d[key].trim();
  }
  if (tokenNames.some((key) => typeof d.tokens[key] !== "string" || !/^#[\da-f]{6}$/i.test(d.tokens[key]))) fail("INVALID_DESIGN");
  const t = d.tokens, text = [t.text, t.mutedText, t.primaryText], semantic = ["#2e7d54", "#8a6508", "#a5281b"], poor = "#a5281b";
  const readable = (foregrounds, backgrounds, ratio = 4.5) => foregrounds.every((fg) => backgrounds.every((bg) => contrast(fg, bg) >= ratio));
  if (!readable(text, [t.surface, t.background, t.softSurface, t.insightSurface]) ||
      !readable([t.primary], [t.surface, t.background, t.softSurface], 3) ||
      !readable(text, ["#fff7ed", "#fff8e6", "#fff7e9"]) ||
      !readable([semantic[0], "#b45309", poor], [t.surface, t.background]) ||
      !readable([poor], [t.softSurface, t.insightSurface, tint(poor, t.surface, 0.08)]) ||
      !semantic.every((fg) => contrast(fg, tint(fg, t.surface, 0.07)) >= 4.5) ||
      !readable([t.primaryText], [t.surface, t.background].map((bg) => tint(t.primary, bg, 0.2))) ||
      !readable(text, [tint(t.primaryText, t.surface, 0.07)])) fail("INVALID_CONTRAST");
  d.logo = logo(d.logo);
  return d;
}
module.exports = { designCopy, organization, exact, crc32 };
