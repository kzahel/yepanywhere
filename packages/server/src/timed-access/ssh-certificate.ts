/**
 * The validity interval of an OpenSSH certificate, read from the file itself.
 * Layout: OpenSSH PROTOCOL.certkeys. Only the dates are used, and only to show
 * the user a window; sshd remains what accepts or refuses the certificate.
 */

/** Length-prefixed public key fields between the nonce and the serial. */
const KEY_FIELDS: Record<string, number> = {
  "ssh-ed25519-cert-v01@openssh.com": 1,
  "ssh-rsa-cert-v01@openssh.com": 2,
  "ecdsa-sha2-nistp256-cert-v01@openssh.com": 2,
  "ecdsa-sha2-nistp384-cert-v01@openssh.com": 2,
  "ecdsa-sha2-nistp521-cert-v01@openssh.com": 2,
  "sk-ssh-ed25519-cert-v01@openssh.com": 2,
  "sk-ecdsa-sha2-nistp256-cert-v01@openssh.com": 3,
};

/** `ssh-keygen -V always:forever` writes the largest 64-bit value. */
const FOREVER = 0xffff_ffff_ffff_ffffn;

export interface CertificateValidity {
  /** Epoch milliseconds. */
  validAfter: number;
  /** Epoch milliseconds, or null when the certificate never expires. */
  validBefore: number | null;
}

/** Null when the text is not a certificate this reader understands. */
export function readCertificateValidity(
  text: string,
): CertificateValidity | null {
  const [type = "", encoded = ""] = text.trim().split(/\s+/, 2);
  const keyFields = Object.hasOwn(KEY_FIELDS, type)
    ? KEY_FIELDS[type]
    : undefined;
  if (keyFields === undefined) return null;
  const blob = Buffer.from(encoded, "base64");
  let offset = 0;
  const field = () => {
    const length = blob.readUInt32BE(offset);
    const start = offset + 4;
    offset = start + length;
    if (offset > blob.length) throw new RangeError("Truncated certificate");
    return blob.subarray(start, offset);
  };
  try {
    if (field().toString("latin1") !== type) return null;
    field(); // nonce
    for (let index = 0; index < keyFields; index++) field();
    offset += 8 + 4; // serial, certificate type
    field(); // key id
    field(); // principals
    const validAfter = blob.readBigUInt64BE(offset);
    const validBefore = blob.readBigUInt64BE(offset + 8);
    return {
      validAfter: Number(validAfter) * 1000,
      validBefore: validBefore === FOREVER ? null : Number(validBefore) * 1000,
    };
  } catch {
    return null;
  }
}
