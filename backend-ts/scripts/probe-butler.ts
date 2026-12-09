/**
 * 一次性诊断脚本：用真实会话数据测量 assistant_session 各 action 的返回体大小与截断情况。
 *
 * 只读：会话元信息直接开库查询（不跑 startup 自愈），事件页走只读 replay。
 * 用法：
 *   USERDATA_DIR=C:/Users/22071/.guada npx ts-node -T scripts/probe-butler.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { SqliteSessionMetaDriver } from '../src/common/store/drivers/sqlite/sqlite-session-meta.driver';
import { JsonlBackend } from '../src/common/persistence/jsonl-backend';
import { SessionReplayService } from '../src/modules/chat/session-replay.service';
import { SessionContentSearchService } from '../src/common/search/session-content-search.service';
import { TokenizerService } from '../src/common/utils/tokenizer.service';
import { TokenCacheService } from '../src/common/utils/token-cache.service';
import { AgentFileStore } from '../src/modules/agents/agent-file.store';
import { SessionInsightsService } from '../src/modules/personal-assistant/butler/session-insights.service';
import type { SessionRow } from '../src/common/store/ports/types';

const dataDir = process.env.USERDATA_DIR;
if (!dataDir) {
  throw new Error('USERDATA_DIR is required');
}
const sessionsDir = path.join(dataDir, 'sessions');
console.log(`data dir: ${dataDir}`);

function jsonStats(value: unknown) {
  const json = JSON.stringify(value);
  return {
    chars: json.length,
    bytes: Buffer.byteLength(json, 'utf8'),
  };
}

function jsonlBytes(sessionId: string): number {
  try {
    const dir = path.join(sessionsDir, sessionId);
    let total = 0;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('seg-') && name.endsWith('.jsonl')) {
        total += fs.statSync(path.join(dir, name)).size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

function topRows<T extends { bytes: number }>(items: T[], n = 10): T[] {
  return [...items].sort((a, b) => b.bytes - a.bytes).slice(0, n);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

async function main() {
  const meta = new SqliteSessionMetaDriver();
  // 直接开库，不调用 startup：避免孤儿/幽灵行收敛改写真实数据
  (meta as any).open();

  const raw = new JsonlBackend();
  const replay = new SessionReplayService(raw);
  const search = new SessionContentSearchService(raw);
  const tokenizer = new TokenizerService(
    new TokenCacheService({ get: () => undefined } as any),
  );
  const agents = new AgentFileStore({
    getSettings: async () => ({}),
  } as any);
  const sessionService = {
    async getSessionById(id: string) {
      const children = await meta.childrenOf(id);
      return {
        id,
        isStreaming: false,
        subSessions: children.map((c) => ({
          id: c.id,
          title: c.title,
          isStreaming: false,
          closedAt: c.closedAt,
        })),
      };
    },
  } as any;
  const insights = new SessionInsightsService(
    meta as any,
    sessionService,
    replay,
    search,
    tokenizer,
    agents,
  );

  const rows: SessionRow[] = await meta.query(
    {
      excludeSessionTypes: ['sub_agent', 'side_chat', 'assistant', 'team'],
    },
    'lastActiveDesc',
  );
  console.log(`web/bot sessions: ${rows.length}`);

  // ── list_sessions ──
  const listDefault = await insights.listSessions({});
  const listMax = await insights.listSessions({
    limit: 50,
    includeArchived: true,
    sessionTypes: ['web', 'bot'],
  });
  const listDefaultStats = jsonStats(listDefault);
  const listMaxStats = jsonStats(listMax);

  // ── search_sessions ──
  const queries = ['docker', 'error', '配置', '测试', 'a', '错误', 'session'];
  const searchResults: Array<Record<string, unknown>> = [];
  for (const query of queries) {
    for (const scope of ['both', 'content', 'title'] as const) {
      const result = await insights.searchSessions({
        query,
        scope,
        limit: 20,
        sessionTypes: ['web', 'bot'],
        includeArchived: true,
      });
      searchResults.push({
        query,
        scope,
        ...jsonStats(result),
        items: result.items.length,
        scannedCandidates: result.scannedCandidates,
        totalCandidates: result.totalCandidates,
        truncated: result.truncated,
      });
    }
  }
  const searchWorst = topRows(
    searchResults.map((r) => ({ ...r, bytes: r.bytes as number })),
    10,
  );

  // ── inspect_session（全部会话，默认 turns=3）──
  const inspectResults: Array<{
    id: string;
    title: string | null;
    bytes: number;
    chars: number;
    jsonlBytes: number;
    subAgents: number;
    error?: string;
  }> = [];
  let inspectDone = 0;
  for (const row of rows) {
    try {
      const result = await insights.inspectSession({ sessionId: row.id });
      const stats = jsonStats(result);
      inspectResults.push({
        id: row.id,
        title: row.title,
        bytes: stats.bytes,
        chars: stats.chars,
        jsonlBytes: jsonlBytes(row.id),
        subAgents: result.session.subAgents.length,
      });
    } catch (error: any) {
      inspectResults.push({
        id: row.id,
        title: row.title,
        bytes: 0,
        chars: 0,
        jsonlBytes: jsonlBytes(row.id),
        subAgents: 0,
        error: `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`,
      });
    }
    inspectDone += 1;
    if (inspectDone % 100 === 0) {
      console.log(`inspect progress ${inspectDone}/${rows.length}`);
    }
  }
  const inspectTop = topRows(inspectResults, 10);
  const inspectErrors = inspectResults.filter((r) => r.error);

  // ── read_transcript（默认 turns=5 / maxTokens=8000，全部会话）──
  const transcriptDefault: Array<{
    id: string;
    title: string | null;
    bytes: number;
    chars: number;
    tokens: number;
    turns: number;
    truncated: boolean;
    hasMore: boolean;
    jsonlBytes: number;
    error?: string;
  }> = [];
  let transcriptDone = 0;
  for (const row of rows) {
    try {
      const result = await insights.readTranscript({
        sessionId: row.id,
        turns: 5,
        maxTokens: 8000,
      });
      const stats = jsonStats(result);
      transcriptDefault.push({
        id: row.id,
        title: row.title,
        bytes: stats.bytes,
        chars: stats.chars,
        tokens: result.stats.tokens,
        turns: result.stats.turns,
        truncated: result.truncated,
        hasMore: result.hasMore,
        jsonlBytes: jsonlBytes(row.id),
      });
    } catch (error: any) {
      transcriptDefault.push({
        id: row.id,
        title: row.title,
        bytes: 0,
        chars: 0,
        tokens: 0,
        turns: 0,
        truncated: false,
        hasMore: false,
        jsonlBytes: jsonlBytes(row.id),
        error: `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`,
      });
    }
    transcriptDone += 1;
    if (transcriptDone % 100 === 0) {
      console.log(`transcript progress ${transcriptDone}/${rows.length}`);
    }
  }
  const transcriptTop = topRows(transcriptDefault, 10);
  const transcriptErrors = transcriptDefault.filter((r) => r.error);
  const truncatedCount = transcriptDefault.filter((r) => r.truncated).length;
  const atBudget = transcriptDefault.filter((r) => r.tokens >= 7000).length;

  // ── read_transcript（上限 turns=20 / maxTokens=12000，全部会话）──
  const transcriptMax: Array<Record<string, unknown>> = [];
  for (const item of transcriptDefault) {
    if (item.error) continue;
    try {
      const result = await insights.readTranscript({
        sessionId: item.id,
        turns: 20,
        maxTokens: 12000,
      });
      transcriptMax.push({
        id: item.id,
        title: item.title,
        ...jsonStats(result),
        tokens: result.stats.tokens,
        turns: result.stats.turns,
        truncated: result.truncated,
        hasMore: result.hasMore,
        jsonlBytes: item.jsonlBytes,
      });
    } catch (error: any) {
      transcriptMax.push({
        id: item.id,
        title: item.title,
        error: `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`,
      });
    }
  }
  const transcriptMaxTop = topRows(
    transcriptMax.map((r) => ({ ...r, bytes: (r.bytes as number) ?? 0 })),
    10,
  );

  // ── 汇总 ──
  const maxInspect = topRows(inspectResults, 1)[0];
  const maxTranscript = topRows(transcriptDefault, 1)[0];
  const maxTranscriptMax = topRows(
    transcriptMax.map((r) => ({ ...r, bytes: (r.bytes as number) ?? 0 })),
    1,
  )[0];

  console.log(
    '\n=== SUMMARY ===\n' +
      JSON.stringify(
        {
          sessions: rows.length,
          list: {
            default: listDefaultStats,
            max50: listMaxStats,
            max50Total: listMax.total,
          },
          search: {
            worst: searchWorst,
          },
          inspect: {
            errors: inspectErrors.length,
            max: maxInspect,
            top10: inspectTop,
          },
          transcriptDefault: {
            errors: transcriptErrors.length,
            truncated: truncatedCount,
            truncatedNoEarlier:
              transcriptDefault.filter((r) => r.truncated && !r.hasMore).length,
            truncatedWithEarlier:
              transcriptDefault.filter((r) => r.truncated && r.hasMore).length,
            atOrAbove7000Tokens: atBudget,
            p95Bytes: percentile(
              transcriptDefault.map((r) => r.bytes),
              0.95,
            ),
            p95Tokens: percentile(
              transcriptDefault.map((r) => r.tokens),
              0.95,
            ),
            max: maxTranscript,
            top10: transcriptTop,
          },
          transcriptMax: {
            errors: transcriptMax.filter((r) => r.error).length,
            truncated: transcriptMax.filter((r) => r.truncated === true).length,
            p95Bytes: percentile(
              transcriptMax.map((r) => (r.bytes as number) ?? 0),
              0.95,
            ),
            p95Tokens: percentile(
              transcriptMax.map((r) => (r.tokens as number) ?? 0),
              0.95,
            ),
            max: maxTranscriptMax,
            top10: transcriptMaxTop,
          },
        },
        null,
        2,
      ),
  );

  (meta as any).db?.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
