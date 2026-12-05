import crypto from "crypto";

// UTF-8 会把孤立代理项替换为 U+FFFD；签名必须绑定原字符串，不能认证另一种 UTF-16 值。
const isWellFormedUnicode = (value: string): boolean =>
  Buffer.from(value, "utf8").toString("utf8") === value;

export class SignedCookieManager {
  private secret: string;

  constructor(secret: string) {
    if (Buffer.byteLength(secret) < 32)
      throw new Error("Session secret must be at least 32 bytes");
    this.secret = secret;
  }

  public sign(value: string): string {
    if (!isWellFormedUnicode(value))
      throw new Error("Cookie value must be well-formed Unicode");
    const signature = crypto
      .createHmac("sha256", this.secret)
      .update(value)
      .digest("base64url");
    return `${value}.${signature}`;
  }

  public verify(signedValue: string): string | null {
    if (!isWellFormedUnicode(signedValue)) return null;
    const lastDot = signedValue.lastIndexOf(".");
    if (lastDot === -1) return null;

    const value = signedValue.slice(0, lastDot);
    const expected = this.sign(value);
    if (
      Buffer.byteLength(signedValue) === Buffer.byteLength(expected) &&
      crypto.timingSafeEqual(Buffer.from(signedValue), Buffer.from(expected))
    ) {
      return value;
    }
    return null;
  }
}
