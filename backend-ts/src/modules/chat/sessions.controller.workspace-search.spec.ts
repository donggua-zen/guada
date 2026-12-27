import { HttpStatus } from "@nestjs/common";
import type { Request } from "express";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SessionsController } from "./sessions.controller";

describe("SessionsController.searchWorkspaceFiles", () => {
  let root: string;
  let controller: SessionsController;
  const getSessionById = jest.fn();
  const resolveSessionWorkspaceDir = jest.fn();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-search-"));
    getSessionById.mockReset();
    resolveSessionWorkspaceDir.mockReset();
    controller = new SessionsController(
      { getSessionById } as any,
      { resolveSessionWorkspaceDir } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("先校验会话，即使空查询也不能绕过 404 或解析未授权的工作区", async () => {
    getSessionById.mockResolvedValue(null);
    await expect(controller.searchWorkspaceFiles("missing", "")).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    expect(getSessionById).toHaveBeenCalledWith("missing");
    expect(resolveSessionWorkspaceDir).not.toHaveBeenCalled();
  });

  it("以当前会话解析出的目录为边界，相同查询不串会话", async () => {
    const sessions = [{ id: "first" }, { id: "second" }];
    getSessionById.mockImplementation(async id => sessions.find(session => session.id === id));
    resolveSessionWorkspaceDir.mockImplementation(async session => path.join(root, session.id));
    for (const { id } of sessions) {
      fs.mkdirSync(path.join(root, id));
      fs.writeFileSync(path.join(root, id, `${id}.md`), "");
    }
    for (const session of sessions) {
      expect(await controller.searchWorkspaceFiles(session.id, ".md")).toEqual({
        paths: [`${session.id}.md`],
        truncated: false,
      });
      expect(resolveSessionWorkspaceDir).toHaveBeenCalledWith(session);
    }
  });

  it("请求已断开时停止扫描", async () => {
    getSessionById.mockResolvedValue({ id: "first" });
    resolveSessionWorkspaceDir.mockResolvedValue(root);
    fs.writeFileSync(path.join(root, "file.txt"), "");
    const req = { socket: { destroyed: true } } as Request;
    expect(await controller.searchWorkspaceFiles("first", "file", req)).toEqual({
      paths: [],
      truncated: true,
    });
  });
});
