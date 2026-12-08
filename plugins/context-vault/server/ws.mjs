import crypto from "node:crypto";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

export function websocketAccept(key) {
  return crypto
    .createHash("sha1")
    .update(`${key}${WEBSOCKET_GUID}`)
    .digest("base64");
}

export function encodeFrame(payload, options = {}) {
  const opcode = options.opcode ?? 0x1;
  const fin = options.fin !== false;
  const mask = options.mask !== false;
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (data.length > MAX_FRAME_BYTES) {
    throw new Error(`websocket frame too large: ${data.length} bytes`);
  }

  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  const maskBit = mask ? 0x80 : 0;
  let header;
  if (data.length < 126) {
    header = Buffer.from([first, maskBit | data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = first;
    header[1] = maskBit | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = first;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  if (!mask) return Buffer.concat([header, data]);

  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.alloc(data.length);
  for (let index = 0; index < data.length; index += 1) {
    masked[index] = data[index] ^ maskKey[index % 4];
  }
  return Buffer.concat([header, maskKey, masked]);
}

export class FrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages = [];
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) break;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) break;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          throw new Error(`websocket frame too large: ${big} bytes`);
        }
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_FRAME_BYTES) {
        throw new Error(`websocket frame too large: ${length} bytes`);
      }
      const maskOffset = offset;
      const dataOffset = offset + (masked ? 4 : 0);
      if (this.buffer.length < dataOffset + length) break;

      const raw = this.buffer.subarray(dataOffset, dataOffset + length);
      let data = raw;
      if (masked) {
        data = Buffer.alloc(length);
        for (let index = 0; index < length; index += 1) {
          data[index] = raw[index] ^ this.buffer[maskOffset + (index % 4)];
        }
      }
      this.buffer = this.buffer.subarray(dataOffset + length);

      if (opcode === 0x8) {
        messages.push({ opcode, data });
        continue;
      }
      if (opcode === 0x9 || opcode === 0xa) {
        messages.push({ opcode, data });
        continue;
      }
      if (opcode === 0x0) {
        if (this.fragmentOpcode == null) continue;
        this.fragments.push(data);
        if (fin) {
          messages.push({
            opcode: this.fragmentOpcode,
            data: Buffer.concat(this.fragments),
          });
          this.fragments = [];
          this.fragmentOpcode = null;
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          messages.push({ opcode, data });
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [data];
        }
      }
    }
    return messages;
  }
}
