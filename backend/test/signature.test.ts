import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { signBody, verifySignature } from "../src/github/signature.js";

describe("verifySignature (Property 6)", () => {
  const bytes = fc.uint8Array({ maxLength: 200 });
  const secret = fc.string({ minLength: 1, maxLength: 40 });

  it("accepts the signature of the same body and secret", () => {
    fc.assert(
      fc.property(bytes, secret, (body, key) => {
        expect(verifySignature(body, signBody(body, key), key)).toBe(true);
      }),
    );
  });

  it("rejects any change to the body, the signature, or the secret", () => {
    fc.assert(
      fc.property(bytes, secret, fc.nat(), (body, key, seed) => {
        const header = signBody(body, key);

        const otherBody = Uint8Array.from([...body, 0x20]);
        expect(verifySignature(otherBody, header, key)).toBe(false);

        const hex = header.slice("sha256=".length);
        const flipAt = seed % hex.length;
        const flipped = hex.slice(0, flipAt) + (hex[flipAt] === "0" ? "1" : "0") + hex.slice(flipAt + 1);
        expect(verifySignature(body, `sha256=${flipped}`, key)).toBe(false);

        expect(verifySignature(body, header, `${key}x`)).toBe(false);
      }),
    );
  });

  it("matches GitHub's documented example", () => {
    // From "Validating webhook deliveries" in the GitHub docs.
    const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    expect(verifySignature("Hello, World!", header, "It's a Secret to Everybody")).toBe(true);
    expect(signBody("Hello, World!", "It's a Secret to Everybody")).toBe(header);
  });

  it("reads strings and bytes the same way, and signs the raw bytes, not a re-serialization", () => {
    const body = '{"a": 1,  "b":2}';
    const header = signBody(body, "k");
    expect(verifySignature(Buffer.from(body, "utf8"), header, "k")).toBe(true);
    expect(verifySignature(JSON.stringify(JSON.parse(body)), header, "k")).toBe(false);
  });

  it.each([
    ["no header", undefined],
    ["empty header", ""],
    ["no prefix", "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
    ["sha1 prefix", "sha1=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
    ["uppercase prefix", "SHA256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
    ["too short", "sha256=757107ea"],
    ["too long", "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17aa"],
    ["not hex", "sha256=zz7107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
    ["uppercase hex", "sha256=757107EA0EB2509FC211221CCE984B8A37570B6D7586C22C46F4379C8B043E17"],
    ["whitespace", "sha256= 757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e1"],
  ])("rejects a malformed header: %s", (_name, header) => {
    expect(verifySignature("Hello, World!", header, "It's a Secret to Everybody")).toBe(false);
  });

  it("rejects an empty secret even when the header was made with one", () => {
    expect(verifySignature("body", signBody("body", ""), "")).toBe(false);
  });
});
