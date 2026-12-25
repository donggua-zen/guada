import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveRelayIdentity } from "./relay-identity";

describe("relay installation identity", () => {
  it("同一数据目录生成稳定 installationId，不同目录得到不同 dataDirKey", () => {
    const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "guada-relay-id-a-"));
    const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "guada-relay-id-b-"));
    try {
      const first = resolveRelayIdentity(homeA);
      const again = resolveRelayIdentity(homeA);
      const other = resolveRelayIdentity(homeB);
      expect(first.installationId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
      expect(again.installationId).toBe(first.installationId);
      expect(again.dataDirKey).toBe(first.dataDirKey);
      expect(other.installationId).not.toBe(first.installationId);
      expect(other.dataDirKey).not.toBe(first.dataDirKey);
      expect(fs.existsSync(path.join(homeA, "relay-identity.json"))).toBe(true);
    } finally {
      fs.rmSync(homeA, { recursive: true, force: true });
      fs.rmSync(homeB, { recursive: true, force: true });
    }
  });

  it("身份文件损坏时重新生成", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "guada-relay-id-bad-"));
    try {
      fs.writeFileSync(path.join(home, "relay-identity.json"), "{bad json", "utf8");
      const identity = resolveRelayIdentity(home);
      expect(identity.installationId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
