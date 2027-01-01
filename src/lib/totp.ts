/**
 * The TOTP pieces both 2FA entry points share: the profile screen's "set up"
 * button and the "secure your account" step offered at registration.
 *
 * One issuer, one algorithm and one digit count — if the two ever drift, a
 * code from one screen would be refused by the other.
 */

import * as OTPAuth from "otpauth";
import QRCode from "qrcode";

export const TOTP_ISSUER = "GameServer Manager";
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;

export interface TotpSecret {
  /** Base32 secret for a manual entry into an authenticator app. */
  secret: string;
  /** The otpauth:// URI (also embedded in the QR code). */
  uri: string;
  /** A data: URL of the QR code, ready to drop into an <img>. */
  qrCode: string;
}

export function makeTotp(username: string, secretBase32?: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: TOTP_ISSUER,
    label: username,
    algorithm: "SHA1",
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    ...(secretBase32 ? { secret: OTPAuth.Secret.fromBase32(secretBase32) } : {}),
  });
}

/** Mint a fresh secret and the QR code for it. */
export async function issueTotpSecret(username: string): Promise<TotpSecret> {
  const totp = makeTotp(username);
  const secret = totp.secret.base32;
  const uri = totp.toString();
  const qrCode = await QRCode.toDataURL(uri);
  return { secret, uri, qrCode };
}

/** Is this 6-digit code valid right now (one step of clock skew either way)? */
export function verifyTotpCode(secretBase32: string, code: string): boolean {
  try {
    const totp = makeTotp("account", secretBase32);
    return totp.validate({ token: String(code).trim(), window: 1 }) !== null;
  } catch {
    return false;
  }
}