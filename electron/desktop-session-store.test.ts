const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  decodeJwtExpiry,
  deserializeSession,
  isCookieExpired,
  parseSetCookie,
  serializeSession,
} = require("./desktop-session-store");
const { DesktopSessionJar } = require("./desktop-session-jar");

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function jwtWithExp(expSeconds: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url");
  return `header.${payload}.signature`;
}

function makeCipher(options: {
  available?: boolean;
  backend?: string;
  failDecrypt?: boolean;
} = {}) {
  const { available = true, backend = "gnome_libsecret", failDecrypt = false } = options;
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (encrypted: Buffer) => {
      if (failDecrypt) throw new Error("bad key");
      return encrypted.toString("utf8").replace(/^enc:/, "");
    },
    getSelectedStorageBackend: () => backend,
  };
}

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guada-session-"));
  return { dir, file: path.join(dir, "desktop-session.v1") };
}

test("parseSetCookie：会话 Cookie 不持久", () => {
  const parsed = parseSetCookie(
    "guada_session=abc; Path=/; HttpOnly; SameSite=Strict",
    NOW,
  );
  assert.deepEqual(parsed, {
    name: "guada_session",
    value: "abc",
    persistent: false,
    expiresAt: undefined,
  });
});

test("parseSetCookie：Max-Age 换算为过期时间", () => {
  const parsed = parseSetCookie("guada_session=t; Max-Age=604800", NOW);
  assert.equal(parsed.persistent, true);
  assert.equal(parsed.expiresAt, NOW + 604800 * 1000);
});

test("parseSetCookie：Max-Age=0 视为立即过期", () => {
  const parsed = parseSetCookie("guada_session=; Max-Age=0", NOW);
  assert.equal(parsed.persistent, true);
  assert.equal(parsed.expiresAt, NOW);
});

test("parseSetCookie：Max-Age 优先于 Expires", () => {
  const parsed = parseSetCookie(
    "a=b; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60",
    NOW,
  );
  assert.equal(parsed.expiresAt, NOW + 60_000);
});

test("parseSetCookie：Expires 可解析时使用它", () => {
  const at = new Date(NOW + DAY).toUTCString();
  const parsed = parseSetCookie(`a=b; Expires=${at}`, NOW);
  assert.equal(parsed.persistent, true);
  assert.equal(parsed.expiresAt, Date.parse(at));
});

test("parseSetCookie：持久但时间不可解析 → 回退 JWT exp", () => {
  const token = jwtWithExp((NOW + 2 * DAY) / 1000);
  const parsed = parseSetCookie(`a=${token}; Expires=not-a-date`, NOW);
  assert.equal(parsed.persistent, true);
  assert.equal(parsed.expiresAt, NOW + 2 * DAY);
});

test("parseSetCookie：持久但时间不可解析且值不是 JWT → 回退 30 天", () => {
  const parsed = parseSetCookie("a=plain-value; Expires=not-a-date", NOW);
  assert.equal(parsed.persistent, true);
  assert.equal(parsed.expiresAt, NOW + 30 * DAY);
});

test("parseSetCookie：非法行返回 null", () => {
  assert.equal(parseSetCookie("", NOW), null);
  assert.equal(parseSetCookie("no-equals", NOW), null);
  assert.equal(parseSetCookie("=value", NOW), null);
});

test("decodeJwtExpiry：只接受带 exp 的三段式 JWT", () => {
  assert.equal(decodeJwtExpiry(jwtWithExp(123)), 123_000);
  assert.equal(decodeJwtExpiry("not-a-jwt"), undefined);
  assert.equal(decodeJwtExpiry("a.b.c"), undefined);
});

test("serializeSession：只保留持久且未过期的 Cookie", () => {
  const raw = serializeSession(
    [
      { name: "persistent", value: "p", expiresAt: NOW + DAY },
      { name: "session", value: "s" },
      { name: "expired", value: "e", expiresAt: NOW - 1 },
      { name: "empty", value: "", expiresAt: NOW + DAY },
    ],
    NOW,
  );
  const envelope = JSON.parse(raw);
  assert.equal(envelope.v, 1);
  assert.deepEqual(envelope.cookies.map((c: { name: string }) => c.name), ["persistent"]);
});

test("deserializeSession：往返一致，并过滤过期/非法项", () => {
  const raw = JSON.stringify({
    v: 1,
    savedAt: NOW,
    cookies: [
      { name: "ok", value: "v", expiresAt: NOW + DAY },
      { name: "expired", value: "v", expiresAt: NOW - 1 },
      { name: "no-exp", value: "v" },
      { name: "", value: "v", expiresAt: NOW + DAY },
    ],
  });
  const cookies = deserializeSession(raw, NOW);
  assert.deepEqual(cookies.map((c: { name: string }) => c.name), ["ok"]);
});

test("deserializeSession：损坏 JSON / 未知版本 → null", () => {
  assert.equal(deserializeSession("not json", NOW), null);
  assert.equal(deserializeSession(JSON.stringify({ v: 2, cookies: [] }), NOW), null);
  assert.equal(deserializeSession(JSON.stringify({ v: 1 }), NOW), null);
});

test("isCookieExpired：无 expiresAt 的会话 Cookie 不按时间过期", () => {
  assert.equal(isCookieExpired({ name: "a", value: "v" }, NOW), false);
  assert.equal(isCookieExpired({ name: "a", value: "v", expiresAt: NOW }, NOW), true);
});

test("DesktopSessionJar：持久 Cookie 加密落盘，重启后可恢复", async () => {
  const { dir, file } = tempFile();
  try {
    const jar = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    jar.capture(["guada_session=tok; Path=/; Max-Age=604800; HttpOnly"]);
    assert.match(jar.header(), /guada_session=tok/);
    await jar.flush();

    const onDisk = fs.readFileSync(file);
    assert.equal(onDisk.toString("utf8").startsWith("enc:"), true);
    assert.equal(onDisk.toString("utf8").includes("tok"), true); // 假 cipher 只是可观察前缀

    const restored = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    await restored.restore();
    assert.equal(restored.header(), "guada_session=tok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DesktopSessionJar：会话 Cookie 只留内存，不落盘", async () => {
  const { dir, file } = tempFile();
  try {
    const jar = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    jar.capture(["guada_session=tok; Path=/; HttpOnly; SameSite=Strict"]);
    assert.equal(jar.header(), "guada_session=tok");
    await jar.flush();
    assert.equal(fs.existsSync(file), false);

    const restored = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    await restored.restore();
    assert.equal(restored.header(), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DesktopSessionJar：登出清空内存并删除文件", async () => {
  const { dir, file } = tempFile();
  try {
    const jar = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    jar.capture(["guada_session=tok; Max-Age=604800"]);
    await jar.flush();
    assert.equal(fs.existsSync(file), true);

    jar.capture(["guada_session=; Path=/; Max-Age=0"]);
    assert.equal(jar.header(), "");
    await jar.flush();
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DesktopSessionJar：后续的会话 Cookie 覆盖持久项时删除文件", async () => {
  const { dir, file } = tempFile();
  try {
    const jar = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    jar.capture(["guada_session=remembered; Max-Age=604800"]);
    await jar.flush();
    assert.equal(fs.existsSync(file), true);

    // 免密 auto-login 下发的是会话 Cookie：同名的旧持久凭据必须被替换掉
    jar.capture(["guada_session=session-only; Path=/"]);
    await jar.flush();
    assert.equal(fs.existsSync(file), false);
    assert.equal(jar.header(), "guada_session=session-only");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DesktopSessionJar：文件损坏/解密失败 → 丢弃并按未登录处理", async () => {
  const { dir, file } = tempFile();
  try {
    fs.writeFileSync(file, "garbage");

    const broken = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher({ failDecrypt: true }),
      now: () => NOW,
    });
    await broken.restore();
    assert.equal(broken.header(), "");
    assert.equal(fs.existsSync(file), false);

    fs.writeFileSync(file, "enc:not json");
    const corrupt = new DesktopSessionJar({
      filePath: file,
      cipher: makeCipher(),
      now: () => NOW,
    });
    await corrupt.restore();
    assert.equal(corrupt.header(), "");
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DesktopSessionJar：系统加密不可用 → 不落盘，但本次进程内仍可用", async () => {
  for (const cipher of [
    makeCipher({ available: false }),
    makeCipher({ backend: "basic_text" }),
  ]) {
    const { dir, file } = tempFile();
    try {
      const jar = new DesktopSessionJar({ filePath: file, cipher, now: () => NOW });
      jar.capture(["guada_session=tok; Max-Age=604800"]);
      assert.equal(jar.header(), "guada_session=tok");
      await jar.flush();
      assert.equal(fs.existsSync(file), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("DesktopSessionJar：恢复时过滤已过期 Cookie，不发送死凭据", async () => {
  const { dir, file } = tempFile();
  try {
    const cipher = makeCipher();
    fs.writeFileSync(
      file,
      cipher.encryptString(
        JSON.stringify({
          v: 1,
          savedAt: NOW,
          cookies: [{ name: "guada_session", value: "stale", expiresAt: NOW - 1 }],
        }),
      ),
    );

    const jar = new DesktopSessionJar({ filePath: file, cipher, now: () => NOW });
    await jar.restore();
    assert.equal(jar.header(), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
