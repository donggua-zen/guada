/// <reference types="jest" />
import { getRetiredToolMessage } from "../../src/modules/tools/retired-tools";

/**
 * 退役工具迁移提示：旧会话里模型会沿用历史上的工具名，执行器在查找之前拦截并返回
 * 「改用什么」的明确指引，而不是让它把"工具不存在"误判为临时故障。
 */
describe("retired-tools 迁移提示", () => {
  it("image_recognize（已并入 image_view）→ 提示改用 image_view", () => {
    const hint = getRetiredToolMessage("image_recognize");
    expect(hint).toContain("image_recognize");
    expect(hint).toContain("image_view");
  });

  it("现役工具不返回提示", () => {
    expect(getRetiredToolMessage("image_view")).toBeUndefined();
  });
});
