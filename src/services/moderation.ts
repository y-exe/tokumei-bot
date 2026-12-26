import { type Guild, type GuildMember, PermissionFlagsBits } from 'discord.js';
import { UserError } from '../domain/errors.js';
import { isBotAdmin } from '../domain/permissions.js';
import type { ReportDetail, Store } from '../infra/store.js';
import type { Posting } from './posting.js';
export type Punishment = 'ban' | 'timeout' | 'restrict' | 'none';
export const punishmentLabels = { ban: 'サーバーBAN', timeout: '1ヶ月TO（28日間）', restrict: '匿名投稿の利用停止', none: '処罰なし' };
export class Moderation {
  constructor(
    readonly store: Store,
    readonly posting: Posting,
  ) {}
  async execute(
    guild: Guild,
    channelId: string,
    messageId: string,
    actorId: string,
    action: Punishment,
    reason: string,
  ): Promise<{ report: ReportDetail; warning: string }> {
    if (!Object.hasOwn(punishmentLabels, action)) throw new UserError('処罰操作を確認してください。');
    const config = (await this.store.settings(guild.id, channelId, true)).config;
    if (config.policy.retentionDays === 0 || config.policy.reportRetentionDays === 0)
      throw new UserError('保存しない設定のチャンネルでは通報処罰を利用できません。');
    const actor = await guild.members.fetch(actorId);
    if (
      !isBotAdmin(actorId) &&
      !actor.permissions.has(PermissionFlagsBits.ManageGuild) &&
      !actor.roles.cache.some((role) => config.moderation.managerRoles.includes(role.id))
    )
      throw new UserError('通報対応の管理権限が必要です。');
    if (action === 'restrict' && !config.moderation.allowChannelRestriction)
      throw new UserError('通報からの匿名投稿の利用停止は、このチャンネルの設定で無効です。');
    const report = await this.store.reportDetail(guild.id, channelId, messageId);
    if (!report) throw new UserError('この通報は対応済みか、処理中・保存期限切れです。');
    if (action !== 'none' && !report.userId) throw new UserError('投稿者対応が保存されていないため処罰できません。');
    let target: GuildMember | null = null;
    if (action === 'ban' || action === 'timeout') {
      const permission = action === 'ban' ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.ModerateMembers;
      if (!isBotAdmin(actorId) && !actor.permissions.has(permission)) throw new UserError('この処罰に必要なDiscordの権限がありません。');
      const me = await guild.members.fetchMe();
      if (!me.permissions.has(permission)) throw new UserError('Botにこの処罰に必要なDiscordの権限がありません。');
      target = await guild.members.fetch(report.userId).catch(() => null);
      if (!target && action === 'timeout') throw new UserError('処罰対象がサーバー内に見つかりません。退出した利用者にはTOを適用できません。');
      if (
        target &&
        (target.id === actor.id ||
          target.id === guild.ownerId ||
          (!isBotAdmin(actorId) && actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) ||
          !(action === 'ban' ? target.bannable : target.moderatable))
      )
        throw new UserError('ロールの順位などにより、この投稿者への処罰は実行できません。');
    }
    const token = await this.store.claimReportAction(guild.id, channelId, messageId);
    let external = false,
      warning = '';
    try {
      // サーバーにいない投稿者でもID指定でのBANは可能(targetがnullなら退出者としてBANする)
      if (action === 'ban') {
        await (target
          ? target.ban({ reason: reason || undefined, deleteMessageSeconds: 0 })
          : guild.members.ban(report.userId, { reason: reason || undefined }));
        external = true;
      }
      if (action === 'timeout') {
        await target!.timeout(28 * 86_400_000 - 60_000, reason || undefined);
        external = true;
      }
      await this.store.finishReportAction(guild.id, messageId, token, actorId, action, reason, action === 'restrict' ? report.userId : undefined);
    } catch (error) {
      if (
        !external &&
        (action === 'none' || action === 'restrict' || (typeof error === 'object' && error && 'code' in error && typeof error.code === 'number'))
      )
        await this.store.releaseReportAction(guild.id, messageId, token).catch(() => undefined);
      throw new UserError(
        external
          ? '処罰は実行されましたが履歴の更新に失敗しました。再実行せずBot管理者へ確認してください。'
          : '処罰の結果を確認できませんでした。二重実行を避けるため、Bot管理者へ確認してください。',
      );
    }
    if (action === 'ban' || action === 'timeout') {
      // 元メッセージが既に本人削除・期限切れなら削除不要(store.postは生存中の投稿のみ返す)。残っていれば削除し、失敗したら警告
      try {
        if (await this.store.post(guild.id, channelId, messageId)) await this.posting.remove(guild.id, channelId, messageId);
      } catch {
        warning = '処罰は実行済みですが、元メッセージを削除できませんでした。';
      }
    }
    return { report, warning };
  }
}
