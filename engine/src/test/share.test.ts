import assert from "node:assert/strict";
import { randomBytes, webcrypto } from "node:crypto";
import { describe, it } from "node:test";
import * as share from "../share.js";

const key = randomBytes(32);
const frame = { jpeg: Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]), meta: { w: 1280, h: 720, url: "https://example.com/", title: "Ví dụ", tab: 0, tabs: [], at: 1 } };

describe("shared sessions", () => {
  it("seals a frame that only the other side, with the key, opens", () => {
    const sealed = share.seal(key, "h", "share-1234", share.packFrame(frame, { control: true }));
    const plain = share.open(key, "h", "share-1234", sealed);
    assert.ok(plain);
    const f = share.unpackFrame(plain);
    assert.ok(f);
    assert.deepEqual([...f.jpeg], [...frame.jpeg]);
    assert.equal(f.meta.title, "Ví dụ");
    assert.equal(f.meta.control, true);
  });

  it("refuses the wrong key, direction or share", () => {
    const sealed = share.seal(key, "h", "share-1234", share.packFrame(frame, {}));
    assert.equal(share.open(randomBytes(32), "h", "share-1234", sealed), null);
    assert.equal(share.open(key, "v", "share-1234", sealed), null, "a frame is not input");
    assert.equal(share.open(key, "h", "share-9999", sealed), null);
    const bent = Buffer.from(sealed);
    bent[20] ^= 1;
    assert.equal(share.open(key, "h", "share-1234", bent), null);
  });

  it("is read by Web Crypto as the server's web viewer does", async () => {
    const sealed = share.seal(key, "h", "abc-def-123", share.packFrame(frame, {}));
    const k = await webcrypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt", "encrypt"]);
    const plain = Buffer.from(
      await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: Buffer.from("h:abc-def-123") }, k, sealed.subarray(12)),
    );
    assert.equal(share.unpackFrame(plain)?.meta.url, "https://example.com/");
    // And input sealed by Web Crypto opens here.
    const iv = randomBytes(12);
    const body = Buffer.concat([Buffer.from([2]), Buffer.from(JSON.stringify([{ t: "key", key: "Enter" }]))]);
    const ct = Buffer.from(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from("v:abc-def-123") }, k, body));
    const back = share.open(key, "v", "abc-def-123", Buffer.concat([iv, ct]));
    assert.equal(back?.subarray(1).toString(), '[{"t":"key","key":"Enter"}]');
  });

  it("takes only a 32-byte key", () => {
    assert.throws(() => share.keyOf("short"));
    assert.equal(share.keyOf(key.toString("base64url")).length, 32);
  });
});
