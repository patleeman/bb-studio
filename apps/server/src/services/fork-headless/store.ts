// BB Studio fork: the headless approver's files, in <data dir>/fork-headless
// (0700). passkeys.json (0600) holds public keys only. enroll-code (0600) is a
// one-time code that exists only while no passkey is enrolled, for at most
// ENROLLMENT_TTL_MS after the server starts; it is deleted on first use.
// Neither is server-owned data, so a server move does not copy them.
import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { WebAuthnError } from "./webauthn.js";

export const HEADLESS_DIR_NAME = "fork-headless";
const PASSKEYS_FILE = "passkeys.json";
const ENROLL_CODE_FILE = "enroll-code";
const ENROLLMENT_TTL_MS = 30 * 60_000;
const MAX_CODE_FAILURES = 5;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface StoredPasskey {
  id: string;
  publicKey: string;
  algorithm: number;
  rpId: string;
  signCount: number;
  name: string;
  createdAt: number;
}

interface PasskeyFile {
  userId: string;
  passkeys: StoredPasskey[];
}

function normalizeCode(value: unknown): string {
  return typeof value === "string"
    ? value.toUpperCase().replace(/[^A-Z0-9]/gu, "")
    : "";
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export class HeadlessPasskeyStore {
  readonly dir: string;
  private enrollment: { codeHash: Buffer; expiresAt: number } | null = null;
  private failures = 0;

  constructor(
    dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.dir = join(dataDir, HEADLESS_DIR_NAME);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }

  private read(): PasskeyFile {
    try {
      const parsed = JSON.parse(
        readFileSync(join(this.dir, PASSKEYS_FILE), "utf8"),
      ) as Partial<PasskeyFile>;
      if (typeof parsed.userId === "string" && Array.isArray(parsed.passkeys)) {
        return { userId: parsed.userId, passkeys: parsed.passkeys };
      }
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") throw error;
    }
    return { userId: randomBytes(16).toString("base64url"), passkeys: [] };
  }

  private write(file: PasskeyFile): void {
    const path = join(this.dir, PASSKEYS_FILE);
    const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  }

  list(): StoredPasskey[] {
    return this.read().passkeys;
  }

  userId(): string {
    const file = this.read();
    if (file.passkeys.length === 0) this.write(file);
    return file.userId;
  }

  add(passkey: StoredPasskey): StoredPasskey {
    const file = this.read();
    if (file.passkeys.some((existing) => existing.id === passkey.id)) {
      throw new WebAuthnError("This passkey is already enrolled");
    }
    file.passkeys.push(passkey);
    this.write(file);
    return passkey;
  }

  updateSignCount(id: string, signCount: number): void {
    const file = this.read();
    const passkey = file.passkeys.find((each) => each.id === id);
    if (passkey === undefined || passkey.signCount === signCount) return;
    passkey.signCount = signCount;
    this.write(file);
  }

  /** Writes a one-time code when no passkey exists; returns where. */
  openEnrollmentIfEmpty(): { path: string; expiresAt: number } | null {
    const path = join(this.dir, ENROLL_CODE_FILE);
    rmSync(path, { force: true });
    if (this.list().length > 0) {
      this.enrollment = null;
      return null;
    }
    let code = "";
    for (let index = 0; index < 12; index += 1) {
      code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    }
    const expiresAt = this.now() + ENROLLMENT_TTL_MS;
    writeFileSync(
      path,
      `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}\n`,
      { mode: 0o600 },
    );
    this.enrollment = { codeHash: digest(code), expiresAt };
    this.failures = 0;
    return { path, expiresAt };
  }

  enrollmentOpen(): boolean {
    return (
      this.enrollment !== null &&
      this.enrollment.expiresAt > this.now() &&
      this.list().length === 0
    );
  }

  /** Throws unless `code` is the open enrollment code. Does not use it up. */
  checkEnrollmentCode(code: unknown): void {
    if (!this.enrollmentOpen() || this.enrollment === null) {
      throw new WebAuthnError(
        "Enrollment is closed. Sign in with an enrolled passkey to add another.",
      );
    }
    const given = digest(normalizeCode(code));
    if (!timingSafeEqual(given, this.enrollment.codeHash)) {
      this.failures += 1;
      if (this.failures >= MAX_CODE_FAILURES) this.closeEnrollment();
      throw new WebAuthnError("Wrong enrollment code");
    }
  }

  closeEnrollment(): void {
    this.enrollment = null;
    rmSync(join(this.dir, ENROLL_CODE_FILE), { force: true });
  }
}
