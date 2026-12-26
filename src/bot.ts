import { ActivityType, Client, Events, GatewayIntentBits, Options } from 'discord.js';
import { App } from './app.js';
import { initializeBotAdmins, refreshBotAdmins } from './domain/permissions.js';
import { commandRegistrationApi, registerGlobalCommands } from './infra/command-registration.js';
import { diagnosticDetails } from './infra/diagnostics.js';
import { healthServer, heartbeat } from './infra/health.js';
import { lookupServer } from './infra/lookup.js';
import { SecretBox } from './infra/secrets.js';
import { Store } from './infra/store.js';
import { Lifecycle } from './lifecycle.js';
import { initializeAnimeNudity } from './media/anime-nudity.js';
import { SafeHttp, WorkQueue } from './media/http.js';
import { initializeNudity } from './media/nudity.js';
import { initializeSafety } from './media/safety.js';
import { MediaService } from './media/service.js';
import sharp from './media/sharp.js';
import { guardChannel } from './services/channel-guard.js';
import { uiEmoji } from './ui/components.js';
import { syncApplicationEmojis } from './ui/emoji-sync.js';

export type ShardId = number | null;
export const shardId: ShardId = process.env.SHARDS !== undefined ? Number.parseInt(process.env.SHARDS, 10) : null;
const primary = shardId === null || shardId === 0;

const token = process.env.DISCORD_BOT_TOKEN ?? process.env.token;
const database = process.env.DATABASE_URL;
const key = process.env.ENCRYPTION_KEY;
if (!token || (!database && !process.env.PGHOST) || !key) throw new Error('Botトークン・PostgreSQL接続設定・ENCRYPTION_KEYを指定してください。');
const concurrency = Number(process.env.MEDIA_CONCURRENCY ?? 2);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('MEDIA_CONCURRENCYは1〜8を指定してください。');
sharp.cache(false);
sharp.concurrency(1);
const secrets = new SecretBox(key);
await initializeBotAdmins(process.env.BOT_ADMIN_ID_URL, async (url) =>
  (await new SafeHttp().get(url, 128, { 'Cache-Control': 'no-cache', Pragma: 'no-cache' })).data.toString('utf8'),
);
const store = new Store(database, secrets);
await store.initialize();
await initializeSafety();
await initializeNudity();
await initializeAnimeNudity();
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  presence: {
    activities: [
      {
        name: '/setup | tokumei-bot by yexe',
        state: `${process.env.LOCAL_DEVELOPMENT === '1' ? '[テスト] ' : ''}/setup | tokumei-bot by yexe`,
        type: ActivityType.Custom,
      },
    ],
  },
  makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
});
const app = new App(client, store, secrets, new MediaService(new SafeHttp(), new WorkQueue(concurrency)));
const lifecycle = new Lifecycle(client, store, app.panels);
let health: import('node:http').Server | undefined;
if (primary) health = healthServer(client, store, Number(process.env.HEALTH_PORT ?? 3000), process.env.LOCAL_DEVELOPMENT === '1' ? '127.0.0.1' : '0.0.0.0');
const lookup =
  primary && process.env.LOOKUP_TAILSCALE_ORIGIN
    ? lookupServer(
        store,
        client,
        process.env.LOOKUP_TAILSCALE_ORIGIN,
        (process.env.LOOKUP_ALLOWED_TAILSCALE_LOGINS ?? '')
          .split(',')
          .map((login) => login.trim())
          .filter(Boolean),
        Number(process.env.LOOKUP_PORT ?? 8765),
      )
    : undefined;
client.on(Events.MessageCreate, (message) => {
  void guardChannel(message, store, app.panels).catch(() => console.error('匿名チャンネルの通常投稿を確認できませんでした。'));
  void app.polls.voteMessage(message).catch(() => console.error('!voteの処理に失敗しました。'));
});
client.on(Events.InteractionCreate, (interaction) => {
  void app.handle(interaction);
});
client.on(Events.GuildCreate, (guild) => {
  void lifecycle.join(guild).catch(() => console.error('サーバー参加の処理に失敗しました。', { guildId: guild.id }));
});
client.on(Events.GuildDelete, (guild) => {
  void lifecycle.leave(guild).catch(() => console.error('サーバー離脱の処理に失敗しました。', { guildId: guild.id }));
});
client.once(Events.ClientReady, async (ready) => {
  if (primary) {
    try {
      const result = await registerGlobalCommands(commandRegistrationApi(ready.rest, ready.application.id));
      console.info(`コマンド同期: ${result.updated ? `${result.registered}個を更新` : '変更なし'} / 重複削除 ${result.removed}個`);
    } catch (error) {
      console.error('コマンド自動同期に失敗しました。Botの起動を続けます。', diagnosticDetails(error));
    }
  }
  try {
    const controller = {
      list: async () => [...(await ready.application.emojis.fetch()).values()],
      create: primary
        ? (name: string, image: Buffer) => ready.application.emojis.create({ name, attachment: image })
        : async () => {
            throw new Error('絵文字の作成はシャード0のみで行います。');
          },
    };
    const result = await syncApplicationEmojis(controller, undefined, !primary);
    Object.assign(uiEmoji, result.mappings);
    console.info(`案内用絵文字: 追加 ${result.created} / 再利用 ${result.reused}`);
    if (result.failed.length) console.error(`絵文字を追加できなかったため標準表示を使用します: ${result.failed.join('・')}`);
  } catch {
    console.error('案内用絵文字の同期に失敗したため標準表示を使用します。');
  }
  await app
    .auditPanels(shardId === null ? undefined : (guildId) => client.guilds.cache.has(guildId))
    .catch(() => console.error('起動時の案内確認に失敗しました。'));
  const pollCount = await app.polls.auditPolls().catch(() => null);
  if (pollCount === null) console.error('起動時の投票再描画に失敗しました。');
  else if (pollCount > 0) console.info(`起動時の投票再描画: ${pollCount}件`);
  if (primary) await app.reports.refreshReportNotices().catch(() => console.error('起動時の通報案内更新に失敗しました。'));
  console.info(`匿名Bot v2 起動完了${shardId !== null ? ` (シャード${shardId})` : ''}: ${ready.user.username}`);
});
if (primary) await store.cleanup();
const cleanup = setInterval(() => {
  app.editors.sweep();
  app.previews.sweep();
  app.textRecoveries.sweep();
  app.posting.sweep();
  if (primary) {
    void store.cleanup().catch(() => console.error('保存期限の削除処理に失敗しました。'));
    void refreshBotAdmins().catch(() => console.error('Bot運営者IDの更新に失敗しました。有効期限後は運営者権限を停止します。'));
    void Promise.all([...new Set([process.env.WATCHER_PUSH_URL, process.env.WATCHER_IMAGE_PUSH_URL])].map((url) => heartbeat(url, client.isReady()))).catch(
      () => console.error('監視への応答に失敗しました。'),
    );
  }
  void app.reports.retryReportNotices().catch(() => console.error('未通知の通報を確認できませんでした。'));
}, 60_000);
cleanup.unref();
// 投票の自動終了は終了時刻の直後に流したいので、クリーンアップとは別に短い間隔で確認する
const pollEnd = setInterval(() => {
  if (primary) void app.polls.endExpiredPolls().catch(() => console.error('投票の自動終了処理に失敗しました。'));
}, 5_000);
pollEnd.unref();
let stopping: Promise<void> | undefined;
export function shutdown(): Promise<void> {
  if (!stopping) {
    stopping = (async () => {
      clearInterval(cleanup);
      health?.close();
      lookup?.close();
      client.destroy();
      await store.close();
    })();
  }
  return stopping;
}
if (process.env.LOCAL_DEVELOPMENT !== '1') {
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}
await client.login(token);
