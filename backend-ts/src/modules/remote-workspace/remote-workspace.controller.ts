import {
  Controller,
  Get,
  Header,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
} from "@nestjs/common";
import { RemoteWorkspaceService } from "./remote-workspace.service";

@Controller("remote-workspace")
export class RemoteWorkspaceController {
  constructor(private readonly service: RemoteWorkspaceService) {}

  @Get("connections")
  async getConnections() {
    return this.service.getConnections();
  }

  @Get("connections/summaries")
  @Header("Cache-Control", "no-store")
  @Header("Pragma", "no-cache")
  async getConnectionSummaries() {
    return { items: await this.service.getConnectionSummaries() };
  }

  @Post("connections")
  async createConnection(
    @Body() body: { name: string; config: any },
  ) {
    return this.service.createConnection(body.name, body.config);
  }

  @Put("connections/:id")
  async updateConnection(
    @Param("id") id: string,
    @Body() body: { name?: string; config?: any },
  ) {
    const result = await this.service.updateConnection(id, body);
    if (!result) return { error: "Connection not found" };
    return result;
  }

  @Delete("connections/:id")
  async deleteConnection(@Param("id") id: string) {
    const success = await this.service.deleteConnection(id);
    return { success };
  }

  @Post("connections/test")
  async testConnection(@Body() body: { config: any }) {
    return this.service.testConnection(body.config);
  }

  @Post("connections/deploy")
  async deployConnection(@Body() body: { config: any }) {
    return this.service.deployConnection(body.config);
  }

  @Get("connections/deploy-log/:jobId")
  async getDeployLog(@Param("jobId") jobId: string) {
    const job = await this.service.getDeployLog(jobId);
    if (!job) return { error: "Job not found" };
    return job;
  }

  @Post("connections/deploy-cancel/:jobId")
  async cancelDeploy(@Param("jobId") jobId: string) {
    return this.service.cancelDeploy(jobId);
  }

  @Post("connections/browse")
  async browsePath(
    @Body() body: { config: any; path: string },
  ) {
    return this.service.browsePath(body.config, body.path);
  }

  /** 运行中的 Docker 容器列表（连接向导的容器选择器用；dockerHost 为空 = 本机） */
  @Get("docker/containers")
  async listDockerContainers(@Query("dockerHost") dockerHost?: string) {
    try {
      return { containers: await this.service.listContainers(dockerHost) };
    } catch (err: any) {
      return { containers: [], error: err?.message || String(err) };
    }
  }

  /** 已安装的 WSL 发行版列表（连接向导的发行版选择器用；非 Windows 返回 available:false） */
  @Get("wsl/distros")
  async listWslDistros() {
    return this.service.listWslDistros();
  }
}
