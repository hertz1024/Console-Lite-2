const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * 纯 JS Snappy 块解压实现（用于只读解析旧版 LevelDB SSTable 数据块）。
 * @param {Uint8Array} input
 * @param {number} [maxOutputBytes]
 * @returns {Uint8Array}
 */
export function uncompressSnappy(input, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  if (!(input instanceof Uint8Array) || input.length === 0) {
    throw new Error('Snappy 输入为空或无效。');
  }
  let pos = 0;
  let uncompressedLength = 0;
  let shift = 0;
  let terminated = false;
  while (pos < input.length) {
    const byte = input[pos++];
    if (shift === 28 && (byte & 0xf0) !== 0) {
      throw new Error('Snappy 长度字段溢出。');
    }
    uncompressedLength += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) {
      terminated = true;
      break;
    }
    shift += 7;
    if (shift > 28) throw new Error('Snappy 长度字段损坏。');
  }
  if (!terminated || !Number.isSafeInteger(uncompressedLength) || uncompressedLength < 0 || uncompressedLength > maxOutputBytes) {
    throw new Error('Snappy 解压长度超出允许范围。');
  }
  // 校验合理压缩比下界：Snappy 单个 2~3 字节 copy token 至多展开 64 字节（< 32×），防止极小载荷直接预分配巨大内存。
  const remainingCompressed = input.length - pos;
  const maxPlausibleOutput = remainingCompressed === 0 ? 0 : Math.min(maxOutputBytes, remainingCompressed * 64 + 64);
  if (uncompressedLength > maxPlausibleOutput) {
    throw new Error('Snappy 压缩比异常或长度字段损坏。');
  }

  const output = new Uint8Array(uncompressedLength);
  let outPos = 0;

  while (pos < input.length) {
    const tag = input[pos++];
    const type = tag & 0x03;

    if (type === 0) {
      let length = (tag >>> 2) + 1;
      if (length > 60) {
        const extraBytes = length - 60;
        if (pos + extraBytes > input.length) throw new Error('Snappy 字面量头截断。');
        let raw = 0;
        for (let i = 0; i < extraBytes; ++i) {
          raw += input[pos++] * (2 ** (i * 8));
        }
        length = raw + 1;
      }
      if (pos + length > input.length || outPos + length > uncompressedLength) {
        throw new Error('Snappy 字面量越界。');
      }
      output.set(input.subarray(pos, pos + length), outPos);
      pos += length;
      outPos += length;
      continue;
    }

    let length = 0;
    let offset = 0;
    if (type === 1) {
      if (pos >= input.length) throw new Error('Snappy 1 字节偏移截断。');
      length = ((tag >>> 2) & 0x07) + 4;
      offset = ((tag & 0xe0) << 3) | input[pos++];
    } else if (type === 2) {
      if (pos + 2 > input.length) throw new Error('Snappy 2 字节偏移截断。');
      length = (tag >>> 2) + 1;
      offset = input[pos] | (input[pos + 1] << 8);
      pos += 2;
    } else {
      if (pos + 4 > input.length) throw new Error('Snappy 4 字节偏移截断。');
      length = (tag >>> 2) + 1;
      offset = (input[pos]
        | (input[pos + 1] << 8)
        | (input[pos + 2] << 16)
        | ((input[pos + 3] << 24) >>> 0)) >>> 0;
      pos += 4;
    }

    if (offset === 0 || offset > outPos || outPos + length > uncompressedLength) {
      throw new Error('Snappy 拷贝偏移或长度无效。');
    }
    for (let i = 0; i < length; ++i) {
      output[outPos] = output[outPos - offset];
      outPos += 1;
    }
  }

  if (outPos !== uncompressedLength) {
    throw new Error('Snappy 解压长度与头部声明不一致。');
  }
  return output;
}

/**
 * 生成未压缩的 Snappy 帧（仅使用字面量块，便于测试夹具构造真实的 Snappy 压缩块）。
 * @param {Uint8Array} raw
 * @returns {Uint8Array}
 */
export function compressSnappySimple(raw) {
  /** @type {number[]} */
  const out = [];
  let len = raw.length;
  do {
    let b = len & 0x7f;
    len >>>= 7;
    if (len > 0) b |= 0x80;
    out.push(b);
  } while (len > 0);

  let pos = 0;
  while (pos < raw.length) {
    const chunk = Math.min(raw.length - pos, 60);
    out.push((chunk - 1) << 2);
    for (let i = 0; i < chunk; ++i) out.push(raw[pos + i]);
    pos += chunk;
  }
  return new Uint8Array(out);
}
