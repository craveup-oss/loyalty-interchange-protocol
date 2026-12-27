import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";

/**
 * Certificates made fresh for each test run, so no key material is ever stored in the
 * repository. Just enough X.509 to stand up a private authority and sign server
 * certificates with it.
 */
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const oid = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const base128 = (value: number): number[] => {
    const digits = [value & 127];
    for (let left = value >> 7; left > 0; left >>= 7) digits.unshift((left & 127) | 128);
    return digits;
  };
  return der(0x06, Buffer.from([first * 40 + second, ...rest.flatMap(base128)]));
};
/** A serial number: the first byte is kept between 0x40 and 0x7f so the number is positive and needs no padding. */
const serial = (): Buffer => {
  const bytes = randomBytes(8);
  return der(0x02, Buffer.concat([Buffer.from([((bytes[0] ?? 0) & 0x3f) | 0x40]), bytes.subarray(1)]));
};
const time = (date: Date): Buffer => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));
const named = (commonName: string): Buffer => sequence(der(0x31, sequence(oid("2.5.4.3"), der(0x0c, Buffer.from(commonName)))));
const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
  sequence(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
const ECDSA_WITH_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));
const pem = (certificate: Buffer): string =>
  `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").replace(/(.{64})/g, "$1\n").trimEnd()}\n-----END CERTIFICATE-----\n`;

interface Subject {
  commonName: string;
  publicKey: KeyObject;
  extensions: Buffer[];
}

function certificate(subject: Subject, issuerName: string, issuerKey: KeyObject): string {
  const now = Date.now();
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    serial(),
    ECDSA_WITH_SHA256,
    named(issuerName),
    sequence(time(new Date(now - 3_600_000)), time(new Date(now + 86_400_000))),
    named(subject.commonName),
    subject.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...subject.extensions))
  );
  const signature = createSign("sha256").update(body).sign(issuerKey);
  return pem(sequence(body, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), signature)));
}

export interface TestAuthority {
  /** The authority's own certificate, to be trusted by the client under test. */
  certificate: string;
  /** A server key and certificate for one host name, signed by this authority. */
  serverFor(hostname: string): { key: string; cert: string };
}

export function createTestAuthority(): TestAuthority {
  const name = "OpenRegulars test authority";
  const authority = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const isAuthority = extension("2.5.29.19", true, sequence(der(0x01, Buffer.from([0xff]))));
  return {
    certificate: certificate({ commonName: name, publicKey: authority.publicKey, extensions: [isAuthority] }, name, authority.privateKey),
    serverFor(hostname) {
      const server = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const names = extension("2.5.29.17", false, sequence(der(0x82, Buffer.from(hostname))));
      return {
        key: server.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        cert: certificate({ commonName: hostname, publicKey: server.publicKey, extensions: [names] }, name, authority.privateKey)
      };
    }
  };
}
