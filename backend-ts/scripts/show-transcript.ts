/**
 * 临时展示脚本：对一个真实长会话调用 read_transcript，打印游标、统计与文本首尾片段。
 * 用法：USERDATA_DIR=C:/Users/22071/.guada npx ts-node -T scripts/show-transcript.ts <sessionId>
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

const sessionId = process.argv[2];
const dataDir = process.env.USERDATA_DIR;
if (!sessionId || !dataDir) {
  throw new Error('usage: USERDATA_DIR=<dir> ts-node scripts/show-transcript.ts <sessionId>');
}

function jsonlBytes(id: string): number {
  try {
    const dir = path.join(dataDir!, 'sessions', id);
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('seg-') && name.endsWith('.jsonl'))
      .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
  } catch {
    return 0;
  }
}

async function main() {
  const meta = new SqliteSessionMetaDriver();
  (meta as any).open();
  const row = await meta.get(sessionId);
  if (!row) throw new Error(`session not found: ${sessionId}`);

  const raw = new JsonlBackend();
  const insights = new SessionInsightsService(
    meta as any,
    {
      getSessionById: async (id: string) => ({
        id,
        isStreaming: false,
        subSessions: [],
      }),
    } as any,
    new SessionReplayService(raw),
    new SessionContentSearchService(raw),
    new TokenizerService(new TokenCacheService({ get: () => undefined } as any)),
    new AgentFileStore({ getSettings: async () => ({}) } as any),
  );

  console.log('SESSION');
  console.log(
    JSON.stringify(
      {
        id: row.id,
        title: row.title,
        sessionType: row.sessionType,
        lastActiveAt: row.lastActiveAt,
        jsonlBytes: jsonlBytes(row.id),
      },
      null,
      2,
    ),
  );

  for (const [label, params] of [
    ['default (turns=5, maxTokens=8000)', { turns: 5, maxTokens: 8000 }],
    ['max (turns=20, maxTokens=12000)', { turns: 20, maxTokens: 12000 }],
  ] as const) {
    const result = await insights.readTranscript({
      sessionId: row.id,
      ...params,
    });
    const lines = result.text.split('\n');
    console.log(`\n=== ${label} ===`);
    console.log(
      JSON.stringify(
        {
          beforeSeq: result.beforeSeq ?? null,
          nextBeforeSeq: result.nextBeforeSeq,
          hasMore: result.hasMore,
          truncated: result.truncated,
          stats: result.stats,
          lines: lines.length,
        },
        null,
        2,
      ),
    );
    if (label.startsWith('default')) {
      console.log('\n--- FOLD / TRUNCATION MARKERS ---');
      console.log(
        lines
          .filter(
            (line) =>
              line.includes('omitted') ||
              line.includes('[truncated') ||
              line.includes('[...truncated...]'),
          )
          .slice(0, 40)
          .join('\n'),
      );
      console.log('\n--- TEXT HEAD (2400 chars) ---');
      console.log(result.text.slice(0, 2400));
      console.log('\n--- TEXT TAIL (1200 chars) ---');
      console.log(result.text.slice(-1200));
    }
  }

  (meta as any).db?.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
