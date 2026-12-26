import { type Client, type ContainerBuilder, MessageFlags, type RepliableInteraction } from 'discord.js';
import type { PostingChannel } from '../domain/channels.js';
import { UserError } from '../domain/errors.js';
import type { ReportNotice, Store } from '../infra/store.js';
import { card, colors, emptyMentions, payload } from '../ui/components.js';
import type { UIInteraction } from '../ui/interaction.js';
import { reportView } from '../ui/report.js';

type Respond = (interaction: RepliableInteraction, components: ContainerBuilder[]) => Promise<void>;
type ChannelFn = (guildId: string, channelId: string, purpose?: string) => Promise<PostingChannel>;

export class Reports {
  private retryingReports = false;
  constructor(
    private readonly client: Client,
    private readonly store: Store,
    private readonly channel: ChannelFn,
    private readonly respond: Respond,
  ) {}

  async refreshReportNotices(guildId?: string, channelId?: string): Promise<void> {
    for await (const notice of this.store.openReportNotices(guildId, channelId)) {
      try {
        const settings = await this.store.settings(notice.guild_id, notice.channel_id, true);
        if (!settings.config.moderation.reportChannel) continue;
        const detail = await this.store.reportDetail(notice.guild_id, notice.channel_id, notice.message_id);
        if (!detail) continue;
        const destination = await this.channel(notice.guild_id, settings.config.moderation.reportChannel);
        await destination.messages.edit(notice.notification_id, {
          content: null,
          embeds: [],
          components: [reportView(detail, !!settings.config.moderation.allowChannelRestriction)],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: emptyMentions,
        });
      } catch {
        console.error('保存済みの通報案内を更新できませんでした。');
      }
    }
  }

  async report(interaction: UIInteraction, messageId: string, reason: string): Promise<void> {
    const post = await this.store.post(interaction.guildId!, interaction.channelId!, messageId);
    if (!post) throw new UserError('この投稿は削除済みか保存期限を過ぎています。');
    const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
    if (!settings.config.moderation.reportChannel) throw new UserError('通報先が設定されていません。');
    const count = await this.store.addReport(post, interaction.user.id, reason.trim(), settings.config.policy.reportRetentionDays);
    if (count >= settings.config.moderation.reportThreshold) {
      try {
        for (const notice of await this.store.pendingReportNotices(interaction.guildId!, messageId)) await this.sendReportNotice(notice);
        const detail = await this.store.reportDetail(interaction.guildId!, interaction.channelId!, messageId);
        if (detail?.notificationId) {
          const destination = await this.channel(interaction.guildId!, settings.config.moderation.reportChannel);
          await destination.messages.edit(detail.notificationId, {
            content: null,
            embeds: [],
            components: [reportView(detail, !!settings.config.moderation.allowChannelRestriction)],
            flags: MessageFlags.IsComponentsV2,
            allowedMentions: emptyMentions,
          });
        }
      } catch (_error) {
        throw new UserError('通報は保存しました。管理者への通知に失敗したため、5分後に再試行します。');
      }
    }
    await this.respond(interaction, [
      card(
        '通報を受け付けました',
        `通報者の名前は通報先の管理者に表示されます。${settings.config.moderation.reportThreshold}人の通報が集まると管理者へ通知します。`,
        colors.success,
      ),
    ]);
  }
  async sendReportNotice(notice: ReportNotice): Promise<void> {
    const { guild_id: guildId, channel_id: channelId, message_id: messageId } = notice;
    const settings = await this.store.settings(guildId, channelId, true);
    if (!settings.config.moderation.reportChannel || notice.count < settings.config.moderation.reportThreshold) return;
    const token = await this.store.claimReportNotification(guildId, messageId);
    if (!token) return;
    try {
      const destination = await this.channel(guildId, settings.config.moderation.reportChannel);
      const detail = await this.store.reportDetail(guildId, channelId, messageId);
      const notification = reportView(detail ?? notice, !!settings.config.moderation.allowChannelRestriction);
      const sent = await destination.send({ ...payload([notification], false), nonce: notice.nonce, enforceNonce: true });
      await this.store.reportNotification(guildId, messageId, token, sent.id);
    } catch (error) {
      await this.store.reportNotification(guildId, messageId, token, null).catch(() => undefined);
      throw error;
    }
  }
  async retryReportNotices(): Promise<void> {
    if (this.retryingReports || !this.client.isReady()) return;
    this.retryingReports = true;
    try {
      for (const notice of await this.store.pendingReportNotices()) {
        await this.sendReportNotice(notice).catch(() => console.error('通報通知の再試行に失敗しました。'));
      }
    } finally {
      this.retryingReports = false;
    }
  }
}
