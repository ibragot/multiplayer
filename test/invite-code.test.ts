import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { parseInviteLink } from "../src/app.js";
import { decodeInvite, encodeInvite, looksLikeCode } from "../src/invite-code.js";

describe("The code for teammates", () => {
  const some = (serverUrl: string) => ({ serverUrl, roomId: `rm_${crypto.randomBytes(5).toString("hex")}`, token: crypto.randomBytes(24).toString("base64url") });

  it("says the same as the link, in one word", () => {
    for (const address of ["https://quiet-lake-moon-bird.trycloudflare.com", "http://192.168.1.20:4317", "http://10.0.0.1:65535", "http://127.0.0.1:1", "https://team.example.com:8443"]) {
      for (let i = 0; i < 200; i++) {
        const invite = some(address);
        const code = encodeInvite(invite);
        assert.match(code, /^MP[0-9A-Za-z]+$/);
        assert.deepEqual(decodeInvite(code), invite);
      }
    }
    assert.ok(encodeInvite(some("https://quiet-lake-moon-bird.trycloudflare.com")).length < 100);
  });

  it("is found in a whole message, and links go on working", () => {
    const invite = some("https://a-b-c-d.trycloudflare.com");
    const code = encodeInvite(invite);
    assert.deepEqual(parseInviteLink(`Join Shop! Run this:\n\nnpx t3-multiplayer\n\n${code}\n`), invite);
    assert.deepEqual(parseInviteLink(`"${code}"`), invite);
    assert.deepEqual(parseInviteLink(`${invite.serverUrl}/r/${invite.roomId}#token=${invite.token}`), invite);
  });

  it("is refused when a part of it is missing", () => {
    const code = encodeInvite(some("https://a-b-c-d.trycloudflare.com"));
    for (const broken of [code.slice(0, -1), code.slice(0, 50), `${code}x`, code.replace(/.$/, (c) => (c === "A" ? "B" : "A"))]) {
      assert.equal(decodeInvite(broken), null);
      assert.ok(looksLikeCode(broken));
      assert.throws(() => parseInviteLink(broken), /Part of this code is missing/);
    }
    assert.equal(decodeInvite("MPEG is a video format, and MP3 is one for music"), null);
  });
});
