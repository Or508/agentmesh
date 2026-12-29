import { X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod, chown } from 'node:fs/promises';
import { join } from 'node:path';
import forge from 'node-forge';

const CERT_DAYS = 365;
const RSA_BITS = 2048;
const CLIENT_GROUP = 1000;

export interface SandboxTlsMaterial {
  caCertPem: string;
  caKeyPem: string;
  serverCertPem: string;
  serverKeyPem: string;
  clientCertPem: string;
  clientKeyPem: string;
}

export async function createSandboxTls(): Promise<SandboxTlsMaterial> {
  const caKeys = forge.pki.rsa.generateKeyPair(RSA_BITS);
  const serverKeys = forge.pki.rsa.generateKeyPair(RSA_BITS);
  const clientKeys = forge.pki.rsa.generateKeyPair(RSA_BITS);

  const caCert = signCertificate({
    publicKey: caKeys.publicKey,
    signingKey: caKeys.privateKey,
    subject: 'agentmesh-sandbox-ca',
    issuer: 'agentmesh-sandbox-ca',
    ca: true,
  });
  const serverCert = signCertificate({
    publicKey: serverKeys.publicKey,
    signingKey: caKeys.privateKey,
    subject: 'sandbox-runner',
    issuer: 'agentmesh-sandbox-ca',
    ca: false,
    server: true,
  });
  const clientCert = signCertificate({
    publicKey: clientKeys.publicKey,
    signingKey: caKeys.privateKey,
    subject: 'agentmesh-api',
    issuer: 'agentmesh-sandbox-ca',
    ca: false,
    client: true,
  });

  return {
    caCertPem: forge.pki.certificateToPem(caCert),
    caKeyPem: forge.pki.privateKeyToPem(caKeys.privateKey),
    serverCertPem: forge.pki.certificateToPem(serverCert),
    serverKeyPem: forge.pki.privateKeyToPem(serverKeys.privateKey),
    clientCertPem: forge.pki.certificateToPem(clientCert),
    clientKeyPem: forge.pki.privateKeyToPem(clientKeys.privateKey),
  };
}

/** Loads a previously written CA, or mints a new one. The server key stays in `directory`. */
export async function loadOrCreateSandboxTls(directory: string): Promise<SandboxTlsMaterial> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const names = [
    'ca.crt',
    'ca.key',
    'server.crt',
    'server.key',
    'client.crt',
    'client.key',
  ] as const;
  const paths = Object.fromEntries(names.map((name) => [name, join(directory, name)])) as Record<
    (typeof names)[number],
    string
  >;

  try {
    const loaded = await Promise.all(names.map((name) => readFile(requiredPath(paths, name), 'utf8')));
    const caCertPem = requiredPem(loaded[0]);
    const caKeyPem = requiredPem(loaded[1]);
    const serverCertPem = requiredPem(loaded[2]);
    const serverKeyPem = requiredPem(loaded[3]);
    const clientCertPem = requiredPem(loaded[4]);
    const clientKeyPem = requiredPem(loaded[5]);
    assertPem(caCertPem, caKeyPem, serverCertPem, serverKeyPem, clientCertPem, clientKeyPem);
    return { caCertPem, caKeyPem, serverCertPem, serverKeyPem, clientCertPem, clientKeyPem };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== undefined && code !== 'ENOENT') throw err;
  }

  const material = await createSandboxTls();
  await writeSecret(paths['ca.crt'], material.caCertPem, 0o644);
  await writeSecret(paths['ca.key'], material.caKeyPem, 0o600);
  await writeSecret(paths['server.crt'], material.serverCertPem, 0o644);
  await writeSecret(paths['server.key'], material.serverKeyPem, 0o600);
  await writeSecret(paths['client.crt'], material.clientCertPem, 0o644);
  await writeSecret(paths['client.key'], material.clientKeyPem, 0o600);
  return material;
}

/**
 * Copies the CA and the API client certificate into a directory the API can read.
 * The server private key and the CA private key are not copied.
 * On Linux the files are group-readable by gid 1000 (the image `node` user) and not world-readable.
 */
export async function publishClientCredentials(
  directory: string,
  material: SandboxTlsMaterial,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o750 });
  const mode = process.platform === 'linux' ? 0o640 : 0o600;
  await writeSecret(join(directory, 'ca.crt'), material.caCertPem, mode);
  await writeSecret(join(directory, 'client.crt'), material.clientCertPem, mode);
  await writeSecret(join(directory, 'client.key'), material.clientKeyPem, mode);
  if (process.platform === 'linux') {
    const gid = Number(process.env.SANDBOX_CLIENT_GID ?? CLIENT_GROUP);
    await chown(directory, 0, gid).catch(() => undefined);
    await chmod(directory, 0o750).catch(() => undefined);
    for (const name of ['ca.crt', 'client.crt', 'client.key']) {
      await chown(join(directory, name), 0, gid).catch(() => undefined);
    }
  }
}

function signCertificate(options: {
  publicKey: forge.pki.rsa.PublicKey;
  signingKey: forge.pki.rsa.PrivateKey;
  subject: string;
  issuer: string;
  ca: boolean;
  server?: boolean;
  client?: boolean;
}): forge.pki.Certificate {
  const cert = forge.pki.createCertificate();
  cert.publicKey = options.publicKey;
  cert.serialNumber = forge.util.bytesToHex(forge.random.getBytesSync(16));
  const now = Date.now();
  cert.validity.notBefore = new Date(now - 5 * 60 * 1000);
  cert.validity.notAfter = new Date(now + CERT_DAYS * 24 * 60 * 60 * 1000);
  const subject = [{ name: 'commonName', value: options.subject }];
  const issuer = [{ name: 'commonName', value: options.issuer }];
  cert.setSubject(subject);
  cert.setIssuer(issuer);

  const extensions: Record<string, unknown>[] = options.ca
    ? [
        { name: 'basicConstraints', cA: true, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      ]
    : [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        {
          name: 'extKeyUsage',
          serverAuth: options.server === true,
          clientAuth: options.client === true,
        },
      ];

  if (options.server) {
    extensions.push({
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 2, value: 'sandbox-runner' },
        { type: 7, ip: '127.0.0.1' },
      ],
    });
  }

  cert.setExtensions(extensions);
  cert.sign(options.signingKey, forge.md.sha256.create());
  return cert;
}

function requiredPath(paths: Record<string, string>, name: string): string {
  const path = paths[name];
  if (!path) throw new Error(`Missing TLS path for ${name}`);
  return path;
}

function requiredPem(pem: string | undefined): string {
  if (!pem) throw new Error('TLS material is incomplete');
  return pem;
}

function assertPem(...pems: string[]): void {
  for (const pem of pems) {
    if (pem.includes('CERTIFICATE')) new X509Certificate(pem);
  }
}

async function writeSecret(path: string, contents: string, mode: number): Promise<void> {
  await writeFile(path, contents, { mode });
  await chmod(path, mode).catch(() => undefined);
}
