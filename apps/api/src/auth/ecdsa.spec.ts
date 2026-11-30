import { createVerify, generateKeyPairSync, sign } from 'node:crypto';
import { derToJoseSignature } from './ecdsa';

describe('derToJoseSignature', () => {
  it('converts DER signatures (what KMS returns) to the 64-byte JWS form', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    // Many signatures, so r/s values with a leading zero byte (shorter) and with the sign pad (longer) both occur.
    for (let i = 0; i < 200; i++) {
      const message = Buffer.from(`message ${i}`);
      const der = sign('sha256', message, privateKey);
      const jose = derToJoseSignature(der);
      expect(jose).toHaveLength(64);
      const ok = createVerify('sha256').update(message).verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, jose);
      expect(ok).toBe(true);
    }
  });

  it('rejects input that is not a DER ECDSA signature', () => {
    expect(() => derToJoseSignature(Buffer.from([1, 2, 3]))).toThrow();
  });
});
