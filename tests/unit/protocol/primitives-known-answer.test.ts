/**
 * Known answers for the protocol's crypto wrappers (packages/protocol/src/crypto/primitives.ts),
 * from sources that do not run noble: the RFC 8032 and RFC 7748 vectors, the XChaCha20-Poly1305
 * vector in the IETF draft, and node:crypto's own ChaCha20-Poly1305, BLAKE2s, HMAC, Ed25519 and
 * X25519.
 *
 * noise-vectors.test.ts pins the Noise handshake on short payloads. Everything else here was
 * covered only by round trips, which pass when encrypt and decrypt share a bug. A peer on another
 * noble release would then fail to read us. The AEAD lengths cross the 16-byte Poly1305 block,
 * the 64-byte ChaCha block and the 128-byte point where Poly1305 switches to two blocks at a time.
 * The BLAKE2s lengths cross the 64-byte line between the one-shot and the streaming path.
 */
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import {
  aeadDecrypt,
  aeadEncrypt,
  bytesToHex,
  deriveLabeledKey,
  ed25519Sign,
  ed25519Verify,
  hashBlake2s,
  hexToBytes,
  noiseHkdf,
  x25519PublicKeyFrom,
  x25519SharedSecret,
  xaeadDecrypt,
  xaeadEncrypt,
} from '../../../packages/protocol/src/crypto/primitives';

const HAS_BLAKE2S = crypto.getHashes().includes('blake2s256');

/** RFC 8032 section 7.1, tests 1 to 3. */
const ED25519_VECTORS = [
  {
    secretKey: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    publicKey: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    message: '',
    signature: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  },
  {
    secretKey: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
    publicKey: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    message: '72',
    signature: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
  },
  {
    secretKey: 'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
    publicKey: 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025',
    message: 'af82',
    signature: '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a',
  },
];

const AEAD_LENGTHS = [0, 1, 15, 16, 17, 63, 64, 65, 127, 128, 129, 255, 256, 257, 512, 1000, 4100];

const FILLS: Array<{ name: string; byteAt: (index: number) => number }> = [
  { name: 'zero', byteAt: () => 0 },
  { name: '0xff', byteAt: () => 0xff },
  { name: 'counting', byteAt: (index) => index & 0xff },
];

function filled(length: number, byteAt: (index: number) => number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) bytes[index] = byteAt(index);
  return bytes;
}

function counting(length: number, start: number): Uint8Array {
  return filled(length, (index) => (start + index) & 0xff);
}

/** node:crypto's ChaCha20-Poly1305 with the Noise nonce: 4 zero bytes, then the counter little-endian. */
function nodeAeadEncrypt(key: Uint8Array, counter: bigint, associatedData: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(counter, 4);
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(associatedData, { plaintextLength: plaintext.length });
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]));
}

function hmacBlake2s(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(crypto.createHmac('blake2s256', key).update(data).digest());
}

/** RFC 5869 HKDF built by hand over node:crypto's HMAC-BLAKE2s. */
function rfc5869Hkdf(salt: Uint8Array, inputKeyMaterial: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const pseudorandomKey = hmacBlake2s(salt, inputKeyMaterial);
  const output = new Uint8Array(length);
  let previousBlock = new Uint8Array(0);
  let written = 0;
  for (let blockIndex = 1; written < length; blockIndex++) {
    previousBlock = hmacBlake2s(pseudorandomKey, Buffer.concat([previousBlock, info, Uint8Array.of(blockIndex)]));
    output.set(previousBlock.subarray(0, Math.min(previousBlock.length, length - written)), written);
    written += previousBlock.length;
  }
  return output;
}

function ed25519PrivateKeyObject(secretKeyHex: string, publicKeyHex: string): crypto.KeyObject {
  return crypto.createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      d: Buffer.from(secretKeyHex, 'hex').toString('base64url'),
      x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  });
}

describe('Ed25519 against RFC 8032', () => {
  it.each(ED25519_VECTORS.map((vector, index) => ({ ...vector, test: index + 1 })))('signs and verifies test $test', (vector) => {
    const message = hexToBytes(vector.message);
    const signature = ed25519Sign(message, hexToBytes(vector.secretKey));

    expect(bytesToHex(signature)).toBe(vector.signature);
    // Ed25519 is deterministic, so node:crypto must produce the same bytes.
    const nodeSignature = crypto.sign(null, message, ed25519PrivateKeyObject(vector.secretKey, vector.publicKey));
    expect(bytesToHex(new Uint8Array(nodeSignature))).toBe(vector.signature);
    expect(ed25519Verify(signature, message, hexToBytes(vector.publicKey))).toBe(true);
  });

  it('rejects a signature with one bit flipped', () => {
    const vector = ED25519_VECTORS[1];
    const corrupted = hexToBytes(vector.signature);
    corrupted[10] ^= 0x01;

    expect(ed25519Verify(corrupted, hexToBytes(vector.message), hexToBytes(vector.publicKey))).toBe(false);
  });
});

describe('X25519 against RFC 7748 section 6.1', () => {
  const aliceSecret = hexToBytes('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const alicePublic = '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a';
  const bobSecret = hexToBytes('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
  const bobPublic = 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f';
  const sharedSecret = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';

  it('derives both public keys and the same shared secret from each side', () => {
    expect(bytesToHex(x25519PublicKeyFrom(aliceSecret))).toBe(alicePublic);
    expect(bytesToHex(x25519PublicKeyFrom(bobSecret))).toBe(bobPublic);
    expect(bytesToHex(x25519SharedSecret(aliceSecret, hexToBytes(bobPublic)))).toBe(sharedSecret);
    expect(bytesToHex(x25519SharedSecret(bobSecret, hexToBytes(alicePublic)))).toBe(sharedSecret);
  });
});

describe('ChaCha20-Poly1305 against node:crypto', () => {
  const key = counting(32, 0x80);
  const associatedData = counting(12, 0x50);

  const cases = AEAD_LENGTHS.flatMap((length) => FILLS.map((fill) => ({ length, fill: fill.name, byteAt: fill.byteAt })));

  it.each(cases)('encrypts $length bytes of $fill fill to the same bytes, with and without associated data', ({ length, byteAt }) => {
    const plaintext = filled(length, byteAt);
    const counter = BigInt(length) * 7n + 3n;

    const withData = aeadEncrypt(key, counter, associatedData, plaintext);
    expect(bytesToHex(withData)).toBe(bytesToHex(nodeAeadEncrypt(key, counter, associatedData, plaintext)));
    const withoutData = aeadEncrypt(key, counter, new Uint8Array(0), plaintext);
    expect(bytesToHex(withoutData)).toBe(bytesToHex(nodeAeadEncrypt(key, counter, new Uint8Array(0), plaintext)));

    expect(bytesToHex(aeadDecrypt(key, counter, associatedData, withData))).toBe(bytesToHex(plaintext));
  });

  it('rejects a ciphertext with one bit flipped', () => {
    const ciphertext = aeadEncrypt(key, 1n, associatedData, counting(300, 0));
    ciphertext[200] ^= 0x01;

    expect(() => aeadDecrypt(key, 1n, associatedData, ciphertext)).toThrow();
  });
});

describe('XChaCha20-Poly1305 against the IETF draft', () => {
  // draft-irtf-cfrg-xchacha, appendix A.3.1. Its 24-byte nonce runs through HChaCha20 first.
  const plaintext = new TextEncoder().encode(
    "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
  );
  const associatedData = hexToBytes('50515253c0c1c2c3c4c5c6c7');
  const key = hexToBytes('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
  const nonce = hexToBytes('404142434445464748494a4b4c4d4e4f5051525354555657');
  const ciphertext = 'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e';
  const tag = 'c0875924c1c7987947deafd8780acf49';

  it('encrypts to the draft ciphertext and tag, and decrypts it back', () => {
    const sealed = xaeadEncrypt(key, nonce, associatedData, plaintext);

    expect(bytesToHex(sealed)).toBe(ciphertext + tag);
    expect(new TextDecoder().decode(xaeadDecrypt(key, nonce, associatedData, sealed))).toBe(new TextDecoder().decode(plaintext));
  });

  it('rejects the draft ciphertext with its tag altered', () => {
    const sealed = hexToBytes(ciphertext + tag);
    sealed[sealed.length - 1] ^= 0x01;

    expect(() => xaeadDecrypt(key, nonce, associatedData, sealed)).toThrow();
  });
});

describe.skipIf(!HAS_BLAKE2S)('BLAKE2s and HKDF against node:crypto', () => {
  it('runs on a Node that has blake2s256, which CI does', () => {
    // describe.skipIf hides the whole block on a Node without it, so this line is what a
    // reader sees when the block runs.
    expect(crypto.getHashes()).toContain('blake2s256');
  });

  it('hashes every length from 0 to 130 bytes to the same digest', () => {
    for (let length = 0; length <= 130; length++) {
      const data = counting(length, length);
      const expected = crypto.createHash('blake2s256').update(data).digest('hex');
      expect(bytesToHex(hashBlake2s(data)), `length ${length}`).toBe(expected);
    }
  });

  it('noiseHkdf matches RFC 5869 with an empty info, for two and three outputs', () => {
    const chainingKey = counting(32, 0x10);
    const inputKeyMaterial = counting(32, 0xa0);
    for (const numOutputs of [2, 3] as const) {
      const expected = rfc5869Hkdf(chainingKey, inputKeyMaterial, new Uint8Array(0), numOutputs * 32);
      const chunks = noiseHkdf(chainingKey, inputKeyMaterial, numOutputs);
      expect(chunks).toHaveLength(numOutputs);
      expect(bytesToHex(Buffer.concat(chunks))).toBe(bytesToHex(expected));
    }
  });

  it('deriveLabeledKey matches RFC 5869 with the label as info and no input key material', () => {
    const chainingKey = counting(32, 0x33);
    for (const length of [16, 32, 64, 80]) {
      const expected = rfc5869Hkdf(chainingKey, new Uint8Array(0), new TextEncoder().encode('kangentic secretstream tx'), length);
      expect(bytesToHex(deriveLabeledKey(chainingKey, 'kangentic secretstream tx', length)), `length ${length}`).toBe(bytesToHex(expected));
    }
  });
});
