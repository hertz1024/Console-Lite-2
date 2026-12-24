/**
 * 零依赖纯 JavaScript ISO/IEC 18004 QR Code Model 2 编码器（Byte 模式，UTF-8）。
 * 支持 Version 1–15（纠错等级 L / M），最高可编码 520 字节（EC-L）或 412 字节（EC-M），
 * 足以离线编码任意长度的 Console Lite 2 会议邀请链接并输出严格 CSP 安全的纯矢量 SVG。
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const rsGenCache = new Map();

function rsGeneratorPoly(degree) {
  const cached = rsGenCache.get(degree);
  if (cached) return cached;
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  rsGenCache.set(degree, poly);
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const coef = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (coef !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], coef);
      }
    }
  }
  return rem;
}

// [ecPerBlock, group1Blocks, group1DataBytes, group2Blocks, group2DataBytes]
const BLOCK_TABLE = {
  L: [
    null,
    [7, 1, 19, 0, 0],     // V1
    [10, 1, 34, 0, 0],    // V2
    [15, 1, 55, 0, 0],    // V3
    [20, 1, 80, 0, 0],    // V4
    [26, 1, 108, 0, 0],   // V5
    [18, 2, 68, 0, 0],    // V6
    [20, 2, 78, 0, 0],    // V7
    [24, 2, 97, 0, 0],    // V8
    [30, 2, 116, 0, 0],   // V9
    [18, 2, 68, 2, 69],   // V10
    [20, 4, 81, 0, 0],    // V11
    [24, 2, 92, 2, 93],   // V12
    [26, 4, 107, 0, 0],   // V13
    [30, 3, 115, 1, 116], // V14
    [22, 5, 87, 1, 88],   // V15
  ],
  M: [
    null,
    [10, 1, 16, 0, 0],    // V1
    [16, 1, 28, 0, 0],    // V2
    [26, 1, 44, 0, 0],    // V3
    [18, 2, 32, 0, 0],    // V4
    [24, 2, 43, 0, 0],    // V5
    [16, 4, 27, 0, 0],    // V6
    [18, 4, 31, 0, 0],    // V7
    [22, 2, 38, 2, 39],   // V8
    [22, 3, 36, 2, 37],   // V9
    [26, 4, 43, 1, 44],   // V10
    [30, 1, 50, 4, 51],   // V11
    [22, 6, 36, 2, 37],   // V12
    [22, 8, 37, 1, 38],   // V13
    [24, 4, 40, 5, 41],   // V14
    [24, 5, 41, 5, 42],   // V15
  ],
};

const ALIGNMENT_CENTERS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
];

const EC_FORMAT_BITS = { L: 0b01, M: 0b00 };
const encoder = new TextEncoder();

function dataCapacityBytes(version, ecLevel) {
  const [, g1b, g1d, g2b, g2d] = BLOCK_TABLE[ecLevel][version];
  return g1b * g1d + g2b * g2d;
}

function chooseVersion(byteLength, ecLevel) {
  for (let version = 1; version <= 15; version += 1) {
    const countBits = version <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLength * 8;
    const neededBytes = Math.ceil(totalBits / 8);
    if (neededBytes <= dataCapacityBytes(version, ecLevel)) {
      return version;
    }
  }
  throw new Error('二维码内容过长，超出当前版本编码容量。');
}

function buildDataCodewords(bytes, version, ecLevel) {
  const totalData = dataCapacityBytes(version, ecLevel);
  const countBits = version <= 9 ? 8 : 16;
  const bits = [];
  const pushBits = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, countBits);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }
  const capacityBits = totalData * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalData);
  const written = bits.length / 8;
  for (let i = 0; i < written; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i * 8 + b];
    }
    codewords[i] = byte;
  }
  const padBytes = [0xec, 0x11];
  for (let i = written; i < totalData; i += 1) {
    codewords[i] = padBytes[(i - written) % 2];
  }
  return codewords;
}

function interleaveBlocks(dataCodewords, version, ecLevel) {
  const [ecPerBlock, g1b, g1d, g2b, g2d] = BLOCK_TABLE[ecLevel][version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1b; i += 1) {
    const block = dataCodewords.subarray(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecPerBlock));
  }
  for (let i = 0; i < g2b; i += 1) {
    const block = dataCodewords.subarray(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecPerBlock));
  }

  const maxDataLen = Math.max(g1d, g2d);
  const result = [];
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) result.push(block[col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (const block of ecBlocks) {
      result.push(block[col]);
    }
  }
  return new Uint8Array(result);
}

function bchEncode(data, dataBits, poly, polyDegree) {
  let rem = data << polyDegree;
  for (let i = dataBits - 1; i >= 0; i -= 1) {
    if ((rem >>> (i + polyDegree)) & 1) {
      rem ^= poly << i;
    }
  }
  return (data << polyDegree) | rem;
}

function formatInfoBits(ecLevel, mask) {
  const payload = (EC_FORMAT_BITS[ecLevel] << 3) | mask;
  return bchEncode(payload, 5, 0x537, 10) ^ 0x5412;
}

function versionInfoBits(version) {
  return bchEncode(version, 6, 0x1f25, 12);
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function createBaseMatrix(version) {
  const size = version * 4 + 17;
  const modules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);
  const setFunc = (r, c, dark) => {
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    reserved[idx] = 1;
  };

  const drawFinder = (top, left) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      const r = top + dy;
      if (r < 0 || r >= size) continue;
      for (let dx = -1; dx <= 7; dx += 1) {
        const c = left + dx;
        if (c < 0 || c >= size) continue;
        const inOuter = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
        const onBorder = dy === 0 || dy === 6 || dx === 0 || dx === 6;
        const inCenter = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
        setFunc(r, c, inOuter && (onBorder || inCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dark = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
          setFunc(r + dy, c + dx, dark);
        }
      }
    }
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve format info strips
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8 * size + i] = 1;
      reserved[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8 * size + (size - 1 - i)] = 1;
    if (i < 7) reserved[(size - 1 - i) * size + 8] = 1;
  }

  // Version info (V7+)
  if (version >= 7) {
    const bits = versionInfoBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = Boolean((bits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFunc(size - 11 + b, a, dark);
      setFunc(a, size - 11 + b, dark);
    }
  }

  return { size, modules, reserved };
}

function writeFormatInfo(modules, size, ecLevel, mask) {
  const bits = formatInfoBits(ecLevel, mask);
  const bit = (i) => ((bits >>> i) & 1);

  // 左上角水平条与垂直条（LSB = bit 0）
  for (let i = 0; i <= 5; i += 1) modules[8 * size + i] = bit(14 - i);
  modules[8 * size + 7] = bit(8);
  modules[8 * size + 8] = bit(7);
  modules[7 * size + 8] = bit(6);
  for (let i = 0; i <= 5; i += 1) modules[(5 - i) * size + 8] = bit(5 - i);

  // 左下角垂直条与右上角水平条
  for (let i = 0; i <= 6; i += 1) modules[(size - 1 - i) * size + 8] = bit(14 - i);
  for (let i = 0; i <= 7; i += 1) modules[8 * size + (size - 8 + i)] = bit(7 - i);
}

function placeDataBits(modules, reserved, size, codewords, mask) {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        const idx = r * size + c;
        if (reserved[idx]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark = Boolean((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1);
          bitIndex += 1;
        }
        if (maskBit(mask, r, c)) dark = !dark;
        modules[idx] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }
}

function computePenalty(modules, size) {
  let penalty = 0;

  // Rule 1: 连续 5 个及以上同色模块（行 + 列）
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const v = modules[r * size + c];
      if (v === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const v = modules[r * size + c];
      if (v === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 同色方块
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c];
      if (v === modules[r * size + c + 1] && v === modules[(r + 1) * size + c] && v === modules[(r + 1) * size + c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: 类 Finder 1:1:3:1:1 比例 + 任一侧 4 个空白
  const checkLine = (getAt) => {
    for (let i = 0; i <= size - 11; i += 1) {
      const a = getAt(i);
      const b = getAt(i + 1);
      const c = getAt(i + 2);
      const d = getAt(i + 3);
      const e = getAt(i + 4);
      const f = getAt(i + 5);
      const g = getAt(i + 6);
      const h = getAt(i + 7);
      const k = getAt(i + 8);
      const l = getAt(i + 9);
      const m = getAt(i + 10);
      if (a && !b && c && d && e && !f && g && !h && !k && !l && !m) penalty += 40;
      else if (!a && !b && !c && !d && e && !f && g && h && k && !l && m) penalty += 40;
    }
  };
  for (let r = 0; r < size; r += 1) checkLine((c) => modules[r * size + c]);
  for (let c = 0; c < size; c += 1) checkLine((r) => modules[r * size + c]);

  // Rule 4: 深色模块占比偏离 50%
  let darkCount = 0;
  for (let i = 0; i < modules.length; i += 1) darkCount += modules[i];
  const percent = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(percent - 50) / 5);
  penalty += k * 10;
  return penalty;
}

/**
 * 将文本编码为 QR Code 矩阵（行优先 Uint8Array，1 表示深色模块，0 表示浅色模块）。
 *
 * @param {string} text
 * @param {{ ecLevel?: 'L' | 'M' }} [options]
 * @returns {{ version: number, size: number, mask: number, ecLevel: 'L' | 'M', modules: Uint8Array }}
 */
export function encodeQrMatrix(text, options = {}) {
  const ecLevel = options.ecLevel === 'L' ? 'L' : 'M';
  const bytes = encoder.encode(String(text));
  const version = chooseVersion(bytes.length, ecLevel);
  const dataCodewords = buildDataCodewords(bytes, version, ecLevel);
  const interleaved = interleaveBlocks(dataCodewords, version, ecLevel);
  const base = createBaseMatrix(version);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = base.modules.slice();
    placeDataBits(candidate, base.reserved, base.size, interleaved, mask);
    writeFormatInfo(candidate, base.size, ecLevel, mask);
    const penalty = computePenalty(candidate, base.size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  return { version, size: base.size, mask: bestMask, ecLevel, modules: bestModules };
}

/**
 * 将 QR 矩阵转为单条 SVG `<path d="...">`（同行连续深色模块合并为水平矩形，大幅减小体积）。
 *
 * @param {{ size: number, modules: Uint8Array }} qr
 * @param {number} [quietZone=4]
 * @returns {{ viewSize: number, path: string }}
 */
export function buildQrSvgPath(qr, quietZone = 4) {
  const margin = Math.max(0, Math.floor(quietZone));
  const { size, modules } = qr;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (!modules[r * size + c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && modules[r * size + c]) c += 1;
      parts.push(`M${start + margin},${r + margin}h${c - start}v1h-${c - start}z`);
    }
  }
  return { viewSize: size + margin * 2, path: parts.join('') };
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * 渲染纯矢量自包含 SVG 字符串（无脚本、无外链，严格兼容 CSP）。
 *
 * @param {string} text
 * @param {{ ecLevel?: 'L' | 'M', quietZone?: number, sizePx?: number, ariaLabel?: string }} [options]
 * @returns {string}
 */
export function renderQrSvg(text, options = {}) {
  const qr = encodeQrMatrix(text, { ecLevel: options.ecLevel });
  const { viewSize, path } = buildQrSvgPath(qr, options.quietZone ?? 4);
  const px = options.sizePx ? ` width="${Math.max(1, Math.round(options.sizePx))}" height="${Math.max(1, Math.round(options.sizePx))}"` : '';
  const label = options.ariaLabel ? ` role="img" aria-label="${escapeXmlAttr(options.ariaLabel)}"` : ' aria-hidden="true"';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}"${px} shape-rendering="crispEdges"${label}><rect width="${viewSize}" height="${viewSize}" fill="#fff"/><path d="${path}" fill="#111"/></svg>`;
}
