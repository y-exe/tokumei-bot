import { ActionRowBuilder, AttachmentBuilder, type ContainerBuilder, MessageFlags, StringSelectMenuBuilder } from 'discord.js';
import { BlockedWordError, UserError } from '../domain/errors.js';
import { mediaBytes, type PostInput, validateText } from '../domain/validation.js';
import type { Store } from '../infra/store.js';
import type { MediaService } from '../media/service.js';
import { bugReportUrl, reportOperation } from '../ui/bug-report.js';
import { card, colors, emptyMentions, payload } from '../ui/components.js';
import type { UIInteraction } from '../ui/interaction.js';
import { type PreviewSession, previewView } from '../ui/post.js';
import type { Sessions } from '../ui/sessions.js';
import { blockedTextView, type TextAction, type TextRecoverySession } from '../ui/text-recovery.js';
import type { Panels } from './panels.js';
import type { Posting } from './posting.js';

type Respond = (interaction: UIInteraction, components: ContainerBuilder[]) => Promise<void>;

export class PostFlows {
  constructor(
    private readonly store: Store,
    private readonly posting: Posting,
    private readonly panels: Panels,
    private readonly media: MediaService,
    private readonly previews: Sessions<PreviewSession>,
    private readonly textRecoveries: Sessions<TextRecoverySession>,
    private readonly respond: Respond,
    private readonly roles: (interaction: UIInteraction) => string[],
  ) {}

  async send(interaction: UIInteraction, content: string, media: PostInput['media'], source?: string, replyTo?: string, videoLinks?: string[]): Promise<void> {
    await this.withBlockedText(interaction, content, { kind: 'post', media, source, replyTo, videoLinks }, async () => {
      const link = await this.posting.publish({
        operationId: interaction.id,
        guildId: interaction.guildId!,
        channelId: interaction.channelId!,
        userId: interaction.user.id,
        roles: this.roles(interaction),
        text: content,
        media,
        source,
        replyTo,
        videoLinks,
      });
      let notice = '';
      try {
        await this.panels.bump(interaction.guildId!, interaction.channelId!);
      } catch {
        notice = '\n案内の再送に失敗しました。投稿は送信済みです。管理者に案内の権限を確認してもらってください。';
      }
      if (notice) await this.respond(interaction, [card('案内を確認してください', `[投稿を開く](${link})${notice}`, colors.warning)]);
      else await interaction.deleteReply().catch(() => console.error('投稿済みの操作画面を閉じられませんでした。'));
    });
  }
  async prepareUrl(interaction: UIInteraction, url: string, content: string, replyTo?: string): Promise<void> {
    await this.withBlockedText(interaction, content, { kind: 'url', url, replyTo }, async () => {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (!settings.enabled) throw new UserError('このチャンネルには匿名投稿が設置されていません。');
      validateText(url, settings.config, 1800, 'source');
      validateText(content, settings.config);
      if (!settings.config.content.caption && content.trim()) throw new UserError('このチャンネルでは画像に説明文を付けられません。');
      await this.posting.preflight(
        { guildId: interaction.guildId!, channelId: interaction.channelId!, userId: interaction.user.id, operationId: interaction.id, text: content },
        settings.config,
      );
      const result = await this.media.fromUrl(url, settings.config, interaction.guildId!);
      const session: PreviewSession = {
        owner: interaction.user.id,
        guildId: interaction.guildId!,
        channelId: interaction.channelId!,
        files: result.files,
        source: result.source,
        text: content,
        warnings: result.warnings,
        selected: result.files.map((_, index) => index),
        sending: false,
        videoLinks: result.videoLinks,
        replyTo,
      };
      const id = this.previews.create(
        session,
        result.files.reduce((sum, file) => sum + mediaBytes(file), 0),
      );
      await interaction.editReply({
        ...payload(previewView(id, session, settings.config.content.caption)),
        flags: MessageFlags.IsComponentsV2,
        files: session.files.map((file) => new AttachmentBuilder(file.data, { name: file.name })),
      });
    });
  }
  async withBlockedText(interaction: UIInteraction, content: string, action: TextAction, operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (!(error instanceof BlockedWordError) || error.scope !== 'body') throw error;
      const bytes = Buffer.byteLength(content) + (action.kind === 'post' ? action.media.reduce((sum, file) => sum + mediaBytes(file), 0) : 0);
      let id: string;
      try {
        id = this.textRecoveries.create(
          {
            owner: interaction.user.id,
            guildId: interaction.guildId!,
            channelId: interaction.channelId!,
            text: content,
            action,
            maxLength: error.maxLength,
            busy: false,
          },
          bytes,
        );
      } catch {
        throw new UserError(`${error.message}\n\nやり直し用の本文を一時保存できませんでした。本文をコピーして投稿し直してください。`);
      }
      await this.respond(interaction, [blockedTextView(id, error, action, bugReportUrl(reportOperation(interaction), undefined, new Date()))]);
    }
  }
  async editPost(interaction: UIInteraction, messageId: string, content: string): Promise<void> {
    await this.withBlockedText(interaction, content, { kind: 'edit', messageId }, async () => {
      await this.posting.edit(interaction.guildId!, interaction.channelId!, messageId, interaction.user.id, content);
      await this.respond(interaction, [card('編集しました', '投稿の本文を更新しました。', colors.success)]);
    });
  }
  async updateCaption(interaction: UIInteraction, previewId: string, content: string, restoring = false): Promise<void> {
    const session = this.previews.get(previewId, interaction.user.id, interaction.guildId!);
    if (session.channelId !== interaction.channelId) throw new UserError('元のチャンネルで操作してください。');
    if (session.sending) throw new UserError('送信中は説明文を変更できません。');
    const settings = await this.store.settings(session.guildId, session.channelId, true);
    if (!settings.config.content.caption) throw new UserError('このチャンネルでは説明文を付けられません。');
    await this.withBlockedText(interaction, content, { kind: 'caption', previewId }, async () => {
      validateText(content, settings.config);
      session.text = content;
      if (restoring)
        await interaction.editReply({
          ...payload(previewView(previewId, session, true)),
          flags: MessageFlags.IsComponentsV2,
          attachments: [],
          files: session.files.map((file) => new AttachmentBuilder(file.data, { name: file.name })),
        });
      else if (interaction.isModalSubmit() && interaction.isFromMessage())
        await interaction.update({ components: previewView(previewId, session, true), allowedMentions: emptyMentions });
      else await this.respond(interaction, previewView(previewId, session, true));
    });
  }
  recovery(interaction: UIInteraction, id: string): TextRecoverySession {
    const session = this.textRecoveries.get(id, interaction.user.id, interaction.guildId!);
    if (session.channelId !== interaction.channelId) throw new UserError('元のチャンネルで操作してください。');
    if (session.busy) throw new UserError('この操作は処理中です。');
    return session;
  }
  async retryText(interaction: UIInteraction, id: string, session: TextRecoverySession, content: string): Promise<void> {
    this.textRecoveries.delete(id);
    const action = session.action;
    if (action.kind === 'post') await this.send(interaction, content, action.media, action.source, action.replyTo, action.videoLinks);
    else if (action.kind === 'url') await this.prepareUrl(interaction, action.url, content, action.replyTo);
    else if (action.kind === 'edit') await this.editPost(interaction, action.messageId, content);
    else await this.updateCaption(interaction, action.previewId, content, true);
  }

  async mine(interaction: UIInteraction): Promise<void> {
    const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
    if (settings.config.policy.retentionDays === 0) {
      await this.respond(interaction, [
        card('投稿履歴を保存していません', 'このチャンネルでは投稿ログを保存しないため、Botによる本人編集・削除・送信結果照合は利用できません。'),
      ]);
      return;
    }
    const posts = await this.store.ownPosts(interaction.guildId!, interaction.channelId!, interaction.user.id);
    const pending = await this.store.uncertainPosts(interaction.guildId!, interaction.channelId!, interaction.user.id);
    const result = card(
      '自分の投稿',
      posts.length
        ? '操作する投稿を選んでください。この一覧はあなただけに表示されています。'
        : pending.length
          ? '送信結果の確認が必要な投稿があります。下の一覧から確認してください。'
          : '保存期間内の投稿はありません。',
    );
    if (posts.length)
      result.addActionRowComponents(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('mine:select')
            .setPlaceholder('投稿を選ぶ')
            .addOptions(
              posts.map((post) => ({
                label: post.content.replace(/\s+/g, ' ').slice(0, 65) || '画像投稿',
                description: new Date(post.created_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }),
                value: post.message_id!,
              })),
            ),
        ),
      );
    const views = [result];
    if (pending.length) {
      const recovery = card(
        '送信結果を確認',
        '通信が途切れた投稿です。再送せず、Discordに届いた投稿を確認します。投稿番号を受け取れなかった場合は自動確認できません。',
        colors.warning,
      );
      recovery.addActionRowComponents(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('recover:select')
            .setPlaceholder('確認する投稿を選ぶ')
            .addOptions(
              pending.map((post) => ({
                label: post.content.replace(/\s+/g, ' ').slice(0, 65) || '画像投稿',
                description: new Date(post.created_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }),
                value: post.operation_id,
              })),
            ),
        ),
      );
      views.push(recovery);
    }
    await this.respond(interaction, views);
  }
}
