import type {
  ContentBlock,
  MessageSource,
} from "../../common/types/conversation.types";
import type { QueueSource } from "../chat/chat-runner.service";
import type { WorkAddress } from "./work.types";

export type WorkNoticeStatus =
  | "pending"
  | "claimed"
  | "delivered"
  | "cancelled";

export type WorkNoticeMode = "inject" | "enqueue";

export interface WorkNoticePayload {
  /** 每个 work 一个 text block（已 system_reminder 包裹） */
  blocks: ContentBlock[];
  /** 与 blocks 一一对应的块级 source */
  noticeSources: MessageSource[];
  /** 消息级代表 source */
  messageSource: MessageSource;
  /** enqueue 通道使用的 QueueSource */
  queueSource: QueueSource;
}

export interface WorkNoticeContentClaim {
  address: WorkAddress;
  runId: string;
}

export interface WorkNoticeRow {
  /** `notice-<runId>`：同一 run 幂等 */
  id: string;
  ownerSessionId: string;
  address: WorkAddress;
  runId: string;
  source: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  payload: WorkNoticePayload;
  contentClaim?: WorkNoticeContentClaim;
  status: WorkNoticeStatus;
  attempts: number;
  leaseUntil?: number;
  deliveredAt?: number;
  reason?: string;
}

export interface WorkNoticeFlushResult {
  /** 通道已接受并 markDelivered 的行数 */
  delivered: number;
  cancelled: number;
  failed: number;
}
