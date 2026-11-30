/**
 * KMS returns ECDSA signatures DER-encoded (ASN.1 SEQUENCE { r INTEGER, s INTEGER }).
 * JWS (ES256) needs the raw form: r and s as 32-byte big-endian numbers, concatenated (64 bytes).
 */
export function derToJoseSignature(der: Uint8Array, size = 32): Buffer {
  let offset = 0;
  const expect = (tag: number) => {
    if (der[offset] !== tag) throw new Error('Invalid DER ECDSA signature');
    offset += 1;
  };
  const readLength = (): number => {
    const first = der[offset++];
    if (first < 0x80) return first;
    const bytes = first & 0x7f;
    let length = 0;
    for (let i = 0; i < bytes; i++) length = (length << 8) | der[offset++];
    return length;
  };
  const readInteger = (): Buffer => {
    expect(0x02);
    const length = readLength();
    let value = Buffer.from(der.subarray(offset, offset + length));
    offset += length;
    while (value.length > size && value[0] === 0) value = value.subarray(1); // drop the sign-padding zero
    if (value.length > size) throw new Error('Invalid DER ECDSA signature');
    return Buffer.concat([Buffer.alloc(size - value.length), value]);
  };

  expect(0x30);
  readLength();
  const r = readInteger();
  const s = readInteger();
  return Buffer.concat([r, s]);
}
