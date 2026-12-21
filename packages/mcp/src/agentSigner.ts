/**
 * Optional agent signer (off by default; the operator enables it with OMEGA_AGENT_SIGNER=1).
 *
 * The agent's key is generated on the agent's machine and kept encrypted at rest in a Web3 Secret Storage v3 file
 * (scrypt + AES-128-CTR, keccak-256 MAC), mode 600, in OMEGA_AGENT_KEYSTORE_DIR (default ~/.omega-agent/keystore),
 * with the passphrase from OMEGA_AGENT_PASSPHRASE. The private key is never returned, printed, logged or put into an
 * error message: callers get the address only. The key signs only `execute` calls to an Omega agent wallet that lists
 * it as an agent, after the policy, cap and simulation checks (agentWallet.ts prepareExecute).
 *
 * Threat model: someone who steals the key file and the passphrase gets exactly the agent's on-chain rights (calls the
 * policy allows, up to the remaining caps, until the key's expiry, and only until the owner revokes it or pauses).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { scrypt as nobleScrypt } from '@noble/hashes/scrypt.js';
import { bytesToHex, getAddress, hexToBytes, keccak256, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

export class AgentSignerError extends Error {}

export interface KdfParams {
  n: number;
  r: number;
  p: number;
}
/** Production scrypt cost (2^17, r 8, p 1: ~128 MiB, about a second). Tests pass cheaper parameters. */
export const DEFAULT_KDF: KdfParams = { n: 2 ** 17, r: 8, p: 1 };
export const MIN_PASSPHRASE = 12;

export interface KeystoreV3 {
  version: 3;
  id: string;
  address?: string;
  crypto: {
    cipher: 'aes-128-ctr';
    ciphertext: string;
    cipherparams: { iv: string };
    kdf: 'scrypt';
    kdfparams: { dklen: number; salt: string; n: number; r: number; p: number };
    mac: string;
  };
}

type Env = Record<string, string | undefined>;

export function signerEnabled(env: Env = process.env): boolean {
  return env.OMEGA_AGENT_SIGNER === '1';
}

export function keystoreDir(env: Env = process.env): string {
  return env.OMEGA_AGENT_KEYSTORE_DIR || path.join(os.homedir(), '.omega-agent', 'keystore');
}

function passphrase(env: Env): string {
  const p = env.OMEGA_AGENT_PASSPHRASE ?? '';
  if (p.length < MIN_PASSPHRASE) throw new AgentSignerError(`Set OMEGA_AGENT_PASSPHRASE (at least ${MIN_PASSPHRASE} characters) in the MCP server's environment; it encrypts the agent key at rest.`);
  return p;
}

/** scrypt: OpenSSL when it accepts the parameters (fast), else the pure-JS @noble/hashes implementation (files written by
 *  other tools with small r, such as the Web3 Secret Storage test vector). */
function derive(pass: string, salt: Buffer, k: KdfParams): Buffer {
  const pw = Buffer.from(pass.normalize('NFKC'), 'utf8');
  try {
    return scryptSync(pw, salt, 32, { N: k.n, r: k.r, p: k.p, maxmem: 256 * k.n * k.r + 1024 * 1024 });
  } catch {
    return Buffer.from(nobleScrypt(pw, salt, { N: k.n, r: k.r, p: k.p, dkLen: 32, maxmem: 2 ** 31 }));
  }
}

export function encryptKeystore(privateKey: Hex, pass: string, kdf: KdfParams = DEFAULT_KDF): KeystoreV3 {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const dk = derive(pass, salt, kdf);
  const c = createCipheriv('aes-128-ctr', dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([c.update(Buffer.from(hexToBytes(privateKey))), c.final()]);
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext]));
  const address = privateKeyToAccount(privateKey).address;
  return {
    version: 3,
    id: randomUUID(),
    address: address.slice(2).toLowerCase(),
    crypto: { cipher: 'aes-128-ctr', ciphertext: ciphertext.toString('hex'), cipherparams: { iv: iv.toString('hex') }, kdf: 'scrypt', kdfparams: { dklen: 32, salt: salt.toString('hex'), n: kdf.n, r: kdf.r, p: kdf.p }, mac: mac.slice(2) },
  };
}

/** Decrypts to an account object. A wrong passphrase or a modified file is refused (MAC). */
export function decryptKeystore(ks: KeystoreV3, pass: string): PrivateKeyAccount {
  return privateKeyToAccount(decryptKeystoreKey(ks, pass));
}

/** The raw key (for this module and tests only; never returned by a tool). */
export function decryptKeystoreKey(ks: KeystoreV3, pass: string): Hex {
  if (ks?.version !== 3 || ks.crypto?.kdf !== 'scrypt' || ks.crypto?.cipher !== 'aes-128-ctr') throw new AgentSignerError('Unsupported keystore file (expected version 3, scrypt, aes-128-ctr).');
  const kp = ks.crypto.kdfparams;
  if (kp.dklen !== 32 || kp.n > 2 ** 20 || kp.r > 16 || kp.p > 16) throw new AgentSignerError('Keystore scrypt parameters are out of range.');
  const dk = derive(pass, Buffer.from(kp.salt, 'hex'), kp);
  const ct = Buffer.from(ks.crypto.ciphertext, 'hex');
  const mac = Buffer.from(keccak256(Buffer.concat([dk.subarray(16, 32), ct])).slice(2), 'hex');
  if (!timingSafeEqual(mac, Buffer.from(ks.crypto.mac, 'hex'))) throw new AgentSignerError('Wrong passphrase, or the keystore file was modified.');
  const d = createDecipheriv('aes-128-ctr', dk.subarray(0, 16), Buffer.from(ks.crypto.cipherparams.iv, 'hex'));
  const pk = bytesToHex(Buffer.concat([d.update(ct), d.final()]));
  if (ks.address && privateKeyToAccount(pk).address.slice(2).toLowerCase() !== ks.address.toLowerCase()) throw new AgentSignerError('The keystore address does not match its key.');
  return pk;
}

function fileFor(dir: string, address: Address): string {
  return path.join(dir, `${address.toLowerCase()}.json`);
}

/** Generates a key locally, writes it encrypted (dir 700, file 600) and returns the address only. */
export function createAgentKey(env: Env = process.env, kdf: KdfParams = DEFAULT_KDF): { address: Address; file: string } {
  if (!signerEnabled(env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
  const pass = passphrase(env);
  const dir = keystoreDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const ks = encryptKeystore(generatePrivateKey(), pass, kdf);
  const address = getAddress(`0x${ks.address!}`);
  const file = fileFor(dir, address);
  writeFileSync(file, JSON.stringify(ks), { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return { address, file };
}

export function listAgentKeys(env: Env = process.env): Address[] {
  const dir = keystoreDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^0x[0-9a-f]{40}\.json$/.test(f))
    .map((f) => getAddress(f.slice(0, 42)));
}

/** Loads the agent account (`address`, or the only key when there is exactly one). Errors never contain key material. */
export function loadAgentAccount(env: Env = process.env, address?: string): PrivateKeyAccount {
  if (!signerEnabled(env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
  const keys = listAgentKeys(env);
  let a: Address | undefined;
  if (address) a = keys.find((k) => k.toLowerCase() === address.toLowerCase());
  else if (keys.length === 1) a = keys[0];
  if (!a) throw new AgentSignerError(address ? `No local agent key for ${address}.` : keys.length ? `Several local agent keys (${keys.join(', ')}): say which one with agent.` : 'No local agent key yet: call omega_agent_key_create first.');
  let ks: KeystoreV3;
  try {
    ks = JSON.parse(readFileSync(fileFor(keystoreDir(env), a), 'utf8')) as KeystoreV3;
  } catch {
    throw new AgentSignerError(`The keystore file for ${a} cannot be read.`);
  }
  return decryptKeystore(ks, passphrase(env));
}
