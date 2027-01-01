/**
 * Self-contained QR code encoder (byte mode, error correction level M).
 * Kept in one function so the Add page can inline it with `qrMatrix.toString()`
 * and draw the result on a canvas without another request.
 */
export function qrMatrix(text: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text));

  // [block count, total codewords, data codewords] per group, error correction level M.
  const RS_BLOCKS = [
    [1, 26, 16],
    [1, 44, 28],
    [1, 70, 44],
    [2, 50, 32],
    [2, 67, 43],
    [4, 43, 27],
    [4, 49, 31],
    [2, 60, 38, 2, 61, 39],
    [3, 58, 36, 2, 59, 37],
    [4, 69, 43, 1, 70, 44],
    [1, 80, 50, 4, 81, 51],
    [6, 58, 36, 2, 59, 37],
    [8, 59, 37, 1, 60, 38],
    [4, 64, 40, 5, 65, 41],
    [5, 65, 41, 5, 66, 42],
    [7, 73, 45, 3, 74, 46],
    [10, 74, 46, 1, 75, 47],
    [9, 69, 43, 4, 70, 44],
    [3, 70, 44, 11, 71, 45],
    [3, 67, 41, 13, 68, 42],
    [17, 68, 42],
    [17, 74, 46],
    [4, 75, 47, 14, 76, 48],
    [6, 73, 45, 14, 74, 46],
    [8, 75, 47, 13, 76, 48],
    [19, 74, 46, 4, 75, 47],
    [22, 73, 45, 3, 74, 46],
    [3, 73, 45, 23, 74, 46],
    [21, 73, 45, 7, 74, 46],
    [19, 75, 47, 10, 76, 48],
    [2, 74, 46, 29, 75, 47],
    [10, 74, 46, 23, 75, 47],
    [14, 74, 46, 21, 75, 47],
    [14, 74, 46, 23, 75, 47],
    [12, 75, 47, 26, 76, 48],
    [6, 75, 47, 34, 76, 48],
    [29, 74, 46, 14, 75, 47],
    [13, 74, 46, 32, 75, 47],
    [40, 75, 47, 7, 76, 48],
    [18, 75, 47, 31, 76, 48],
  ];
  const ALIGN = [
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
    [6, 26, 50, 74],
    [6, 30, 54, 78],
    [6, 30, 56, 82],
    [6, 30, 58, 86],
    [6, 34, 62, 90],
    [6, 28, 50, 72, 94],
    [6, 26, 50, 74, 98],
    [6, 30, 54, 78, 102],
    [6, 28, 54, 80, 106],
    [6, 32, 58, 84, 110],
    [6, 30, 58, 86, 114],
    [6, 34, 62, 90, 118],
    [6, 26, 50, 74, 98, 122],
    [6, 30, 54, 78, 102, 126],
    [6, 26, 52, 78, 104, 130],
    [6, 30, 56, 82, 108, 134],
    [6, 34, 60, 86, 112, 138],
    [6, 30, 58, 86, 114, 142],
    [6, 34, 62, 90, 118, 146],
    [6, 30, 54, 78, 102, 126, 150],
    [6, 24, 50, 76, 102, 128, 154],
    [6, 28, 54, 80, 106, 132, 158],
    [6, 32, 58, 84, 110, 136, 162],
    [6, 26, 54, 82, 110, 138, 166],
    [6, 30, 58, 86, 114, 142, 170],
  ];

  const nonAscii = bytes.some((b) => b >= 128);
  let version = 0;
  let spec: number[] = [];
  let totalData = 0;
  for (let v = 1; v <= 40; v++) {
    const s = RS_BLOCKS[v - 1];
    let dc = 0;
    for (let i = 0; i < s.length; i += 3) dc += s[i] * s[i + 2];
    if ((nonAscii ? 12 : 0) + 4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= dc * 8) {
      version = v;
      spec = s;
      totalData = dc;
      break;
    }
  }
  if (!version) throw new Error("Text is too long for a QR code");

  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  if (nonAscii) {
    put(7, 4); // ECI mode indicator
    put(26, 8); // UTF-8 ECI assignment number
  }
  put(4, 4); // Byte mode
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  for (let i = 0; i < 4 && bits.length < totalData * 8; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  for (let pad = 0xec; data.length < totalData; pad ^= 0xfd) data.push(pad);

  const gfExp = new Array<number>(256);
  const gfLog = new Array<number>(256);
  for (let i = 0, x = 1; i < 255; i++) {
    gfExp[i] = x;
    gfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  const gfMul = (a: number, b: number) => (a && b ? gfExp[(gfLog[a] + gfLog[b]) % 255] : 0);
  const rsEcc = (source: number[], degree: number) => {
    let gen = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array<number>(gen.length + 1).fill(0);
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gfMul(gen[j], gfExp[i]);
        next[j + 1] ^= gen[j];
      }
      gen = next;
    }
    const div = gen.slice(0, degree).reverse();
    const rem = new Array<number>(degree).fill(0);
    for (const b of source) {
      const factor = b ^ rem[0];
      rem.shift();
      rem.push(0);
      if (factor) {
        for (let j = 0; j < degree; j++) rem[j] ^= gfMul(div[j], factor);
      }
    }
    return rem;
  };

  const blocks: { data: number[]; ecc: number[] }[] = [];
  let offset = 0;
  for (let i = 0; i < spec.length; i += 3) {
    const count = spec[i];
    const total = spec[i + 1];
    const dc = spec[i + 2];
    for (let j = 0; j < count; j++) {
      const blockData = data.slice(offset, offset + dc);
      offset += dc;
      blocks.push({ data: blockData, ecc: rsEcc(blockData, total - dc) });
    }
  }
  const codewords: number[] = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  const maxEcc = Math.max(...blocks.map((b) => b.ecc.length));
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) codewords.push(b.data[i]);
  }
  for (let i = 0; i < maxEcc; i++) {
    for (const b of blocks) if (i < b.ecc.length) codewords.push(b.ecc[i]);
  }

  const size = version * 4 + 17;
  const bchTypeInfo = (value: number) => {
    let d = value << 10;
    while (d.toString(2).length - 11 >= 0) d ^= 0x537 << (d.toString(2).length - 11);
    return ((value << 10) | d) ^ 0x5412;
  };
  const bchTypeNumber = (value: number) => {
    let d = value << 12;
    while (d.toString(2).length - 13 >= 0) d ^= 0x1f25 << (d.toString(2).length - 13);
    return (value << 12) | d;
  };
  const maskAt = (mask: number, row: number, col: number) => {
    switch (mask) {
      case 0: return (row + col) % 2 === 0;
      case 1: return row % 2 === 0;
      case 2: return col % 3 === 0;
      case 3: return (row + col) % 3 === 0;
      case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
      case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
      case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
      default: return (((row * col) % 3) + ((row + col) % 2)) % 2 === 0;
    }
  };

  const base: (boolean | null)[][] = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null));
  const probe = (row: number, col: number) => {
    for (let r = -1; r <= 7; r++) {
      if (row + r < 0 || row + r >= size) continue;
      for (let c = -1; c <= 7; c++) {
        if (col + c < 0 || col + c >= size) continue;
        base[row + r][col + c] =
          (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
          (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      }
    }
  };
  probe(0, 0);
  probe(size - 7, 0);
  probe(0, size - 7);

  const positions = ALIGN[version - 1];
  for (const row of positions) {
    for (const col of positions) {
      if (base[row][col] !== null) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          base[row + r][col + c] = r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0);
        }
      }
    }
  }
  for (let r = 8; r < size - 8; r++) if (base[r][6] === null) base[r][6] = r % 2 === 0;
  for (let c = 8; c < size - 8; c++) if (base[6][c] === null) base[6][c] = c % 2 === 0;

  const drawFormat = (m: (boolean | null)[][], mask: number) => {
    const info = bchTypeInfo(mask); // error correction level M = 0
    for (let i = 0; i < 15; i++) {
      const dark = ((info >> i) & 1) === 1;
      if (i < 6) m[i][8] = dark;
      else if (i < 8) m[i + 1][8] = dark;
      else m[size - 15 + i][8] = dark;
    }
    for (let i = 0; i < 15; i++) {
      const dark = ((info >> i) & 1) === 1;
      if (i < 8) m[8][size - i - 1] = dark;
      else if (i < 9) m[8][15 - i] = dark;
      else m[8][15 - i - 1] = dark;
    }
    m[size - 8][8] = true;
  };
  if (version >= 7) {
    const info = bchTypeNumber(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((info >> i) & 1) === 1;
      base[Math.floor(i / 3)][(i % 3) + size - 11] = dark;
      base[(i % 3) + size - 11][Math.floor(i / 3)] = dark;
    }
  }

  const build = (mask: number) => {
    const m = base.map((row) => row.slice());
    drawFormat(m, mask);
    let dir = -1;
    let row = size - 1;
    let bit = 7;
    let byte = 0;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (;;) {
        for (let c = 0; c < 2; c++) {
          const x = col - c;
          if (m[row][x] === null) {
            let dark = byte < codewords.length && ((codewords[byte] >>> bit) & 1) === 1;
            if (maskAt(mask, row, x)) dark = !dark;
            m[row][x] = dark;
            bit--;
            if (bit === -1) {
              byte++;
              bit = 7;
            }
          }
        }
        row += dir;
        if (row < 0 || row >= size) {
          row -= dir;
          dir = -dir;
          break;
        }
      }
    }
    return m as boolean[][];
  };

  const lostPoint = (m: boolean[][]) => {
    let score = 0;
    // Rule 1: runs of five or more same-colored modules in a row or column.
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) run++;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (m[r][c] === m[r - 1][c]) run++;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    // Rule 2: 2x2 blocks of the same color.
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const n = Number(m[r][c]) + Number(m[r + 1][c]) + Number(m[r][c + 1]) + Number(m[r + 1][c + 1]);
        if (n === 0 || n === 4) score += 3;
      }
    }
    // Rule 3: finder-like 1:1:3:1:1 patterns with four light modules beside them.
    const finderLike = (len: number, get: (i: number) => boolean) => {
      for (let i = 0; i <= len - 7; i++) {
        if (!(get(i) && !get(i + 1) && get(i + 2) && get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6))) continue;
        let before = i >= 4;
        for (let k = i - 4; before && k < i; k++) if (get(k)) before = false;
        let after = i + 11 <= len;
        for (let k = i + 7; after && k < i + 11; k++) if (get(k)) after = false;
        if (before) score += 40;
        if (after) score += 40;
      }
    };
    for (let r = 0; r < size; r++) finderLike(size, (c) => m[r][c]);
    for (let c = 0; c < size; c++) finderLike(size, (r) => m[r][c]);
    // Rule 4: the balance of dark and light modules.
    let darkCount = 0;
    for (const row of m) for (const cell of row) if (cell) darkCount++;
    score += (Math.abs((100 * darkCount) / (size * size) - 50) / 5) * 10;
    return score;
  };

  let best = build(0);
  let bestScore = lostPoint(best);
  for (let mask = 1; mask < 8; mask++) {
    const candidate = build(mask);
    const score = lostPoint(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}
