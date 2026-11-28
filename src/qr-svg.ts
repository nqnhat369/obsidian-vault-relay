import { base64ToBytes, bytesToBase64, bytesToUtf8, utf8ToBytes } from "./crypto-git.ts";
import type { AuthMethod } from "./types.ts";

export interface PairingPayload {
  repo: string;
  branch: string;
  customBranchLocked: boolean;
  authMethod: AuthMethod;
  oauthClientId?: string;
  githubAppSlug?: string;
  pat: string;
  refreshToken?: string;
  tokenExpiresAt?: number | null;
}

/**
 * Encodes pairing credentials into an Obsidian protocol URI:
 * obsidian://vault-relay-pair?d=<base64url>
 */
export function encodePairingUri(payload: PairingPayload): string {
  const rawObj: Record<string, unknown> = {
    r: payload.repo,
    b: payload.branch,
    l: payload.customBranchLocked ? 1 : 0,
    m: payload.authMethod,
    c: payload.oauthClientId || "",
    s: payload.githubAppSlug || "",
    t: payload.pat
  };
  if (payload.refreshToken) {
    rawObj.rt = payload.refreshToken;
  }
  if (typeof payload.tokenExpiresAt === "number" && payload.tokenExpiresAt > 0) {
    rawObj.te = payload.tokenExpiresAt;
  }
  const compact = JSON.stringify(rawObj);
  const b64url = bytesToBase64(utf8ToBytes(compact))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return `obsidian://vault-relay-pair?d=${b64url}`;
}

/**
 * Decodes either a full obsidian://vault-relay-pair?d=... URI or raw base64url token.
 */
export function decodePairingInput(raw: string): PairingPayload | null {
  let token = raw.trim();
  if (!token) return null;

  if (token.startsWith("obsidian://")) {
    try {
      const u = new URL(token);
      token = u.searchParams.get("d") || "";
    } catch {
      const idx = token.indexOf("d=");
      token = idx >= 0 ? token.slice(idx + 2).split("&")[0] : "";
    }
  }

  if (!token) return null;
  try {
    let stdB64 = token.replace(/-/g, "+").replace(/_/g, "/");
    while (stdB64.length % 4 !== 0) stdB64 += "=";
    const json = JSON.parse(bytesToUtf8(base64ToBytes(stdB64)));
    if (!json || typeof json.r !== "string" || typeof json.t !== "string" || !json.t.trim()) {
      return null;
    }
    return {
      repo: json.r.trim(),
      branch: typeof json.b === "string" && json.b.trim() ? json.b.trim() : "main",
      customBranchLocked: Boolean(json.l),
      authMethod: json.m === "manual-pat" ? "manual-pat" : "oauth-device",
      oauthClientId: typeof json.c === "string" ? json.c : "",
      githubAppSlug: typeof json.s === "string" ? json.s : "",
      pat: json.t.trim(),
      refreshToken: typeof json.rt === "string" ? json.rt.trim() : "",
      tokenExpiresAt: typeof json.te === "number" ? json.te : null
    };
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Zero-Dependency ISO/IEC 18004 QR Code Generator (Byte Mode, ECC Level L, V1-V16)
// Renders a crisp dark-on-white <svg> string with 4-module quiet zone.
// ═══════════════════════════════════════════════════════════════════════════

interface VersionSpec {
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  align: number[];
}

const VERSION_L_SPECS: readonly VersionSpec[] = [
  { ecPerBlock: 0, g1Blocks: 0, g1Data: 0, g2Blocks: 0, g2Data: 0, align: [] },
  { ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, align: [] }, // V1
  { ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, align: [6, 18] }, // V2
  { ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, align: [6, 22] }, // V3
  { ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, align: [6, 26] }, // V4
  { ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, align: [6, 30] }, // V5
  { ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, align: [6, 34] }, // V6
  { ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] }, // V7
  { ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, align: [6, 24, 42] }, // V8
  { ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, align: [6, 26, 46] }, // V9
  { ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, align: [6, 28, 50] }, // V10
  { ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0, align: [6, 30, 54] }, // V11
  { ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93, align: [6, 32, 58] }, // V12
  { ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0, align: [6, 34, 62] }, // V13
  { ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116, align: [6, 26, 46, 66] }, // V14
  { ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88, align: [6, 26, 48, 70] }, // V15
  { ecPerBlock: 24, g1Blocks: 5, g1Data: 98, g2Blocks: 1, g2Data: 99, align: [6, 26, 50, 74] } // V16
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsComputeRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], root);
    }
    gen = next;
  }

  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

export function generateQrSvg(text: string, pixelSize = 216): string {
  const payload = utf8ToBytes(text);

  let version = 0;
  for (let v = 1; v <= 16; v++) {
    const spec = VERSION_L_SPECS[v];
    const totalData = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const maxBytes = Math.floor((totalData * 8 - headerBits) / 8);
    if (payload.length <= maxBytes) {
      version = v;
      break;
    }
  }
  if (version === 0) {
    throw new Error("QR payload exceeds Version 16 capacity (586 bytes)");
  }

  const spec = VERSION_L_SPECS[version];
  const totalDataBytes = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;

  // Build bit stream: Mode 0100 (Byte), count, payload, terminator, pad bytes 0xEC/0x11
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(payload.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < payload.length; i++) {
    pushBits(payload[i], 8);
  }

  const maxDataBits = totalDataBytes * 8;
  pushBits(0, Math.min(4, maxDataBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords = new Uint8Array(totalDataBytes);
  for (let i = 0; i < bits.length / 8; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    dataCodewords[i] = b;
  }
  let padIdx = bits.length / 8;
  let togglePad = false;
  while (padIdx < totalDataBytes) {
    dataCodewords[padIdx++] = togglePad ? 0x11 : 0xec;
    togglePad = !togglePad;
  }

  // Split into RS blocks & interleave
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const blk = dataCodewords.subarray(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const blk = dataCodewords.subarray(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, spec.ecPerBlock));
  }

  const finalCodewords: number[] = [];
  const maxBlockLen = Math.max(spec.g1Data, spec.g2Data);
  for (let col = 0; col < maxBlockLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) finalCodewords.push(blk[col]);
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const ec of ecBlocks) {
      finalCodewords.push(ec[col]);
    }
  }

  // Matrix construction
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark;
      isFunc[r][c] = true;
    }
  };

  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const rr = topR + dr;
        const cc = leftC + dc;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(rr, cc, inOuter && (onRing || inCore));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const align = spec.align;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === align.length - 1) ||
        (i === align.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = align[i];
      const cc = align[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve Format Info & Dark Module
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info for V7+
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // Place data & EC bits in 2-column upward/downward zigzag
  let bitIdx = 0;
  const totalBits = finalCodewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((finalCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx++;
          }
          modules[r][c] = dark;
        }
      }
    }
    upward = !upward;
  }

  // Apply Mask 0 ((r + c) % 2 === 0) and write Format Information (ECC Level L = 01, Mask = 000)
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && (r + c) % 2 === 0) {
        modules[r][c] = !modules[r][c];
      }
    }
  }

  const formatData = (0b01 << 3) | 0; // Level L (01), Mask 0 (000)
  let fRem = formatData;
  for (let i = 0; i < 10; i++) {
    fRem = (fRem << 1) ^ ((fRem >>> 9) * 0x537);
  }
  const formatBits = ((formatData << 10) | fRem) ^ 0x5412;
  const fBit = (idx: number) => ((formatBits >>> idx) & 1) === 1;

  // Top-left format bits (MSB 14 -> LSB 0)
  const row8Cols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i++) modules[8][row8Cols[i]] = fBit(14 - i);
  const col8Rows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i++) modules[col8Rows[i]][8] = fBit(6 - i);

  // Split bottom-left & top-right format bits
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = fBit(14 - i);
  for (let i = 0; i < 8; i++) modules[8][size - 8 + i] = fBit(7 - i);

  // Render crisp SVG with 4-module white quiet zone
  const quiet = 4;
  const viewSize = size + quiet * 2;
  let pathD = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        pathD += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img" aria-label="Vault Relay Pairing QR Code"><rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/><path d="${pathD}" fill="#0f172a"/></svg>`;
}
