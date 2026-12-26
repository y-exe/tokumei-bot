import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Client,
  ComponentType,
  type ContainerBuilder,
  DiscordAPIError,
  GuildMember,
  type Interaction,
  MessageFlags,
  ModalBuilder,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
} from 'discord.js';
import { ZodError } from 'zod';
import { maskBlockedWords } from './domain/blocked-words.js';
import { isPostingChannel, type PostingChannel } from './domain/channels.js';
import { freshSetup, importTemplate, parseRetention, resolveConfig } from './domain/config.js';
import { errorMessage, FloodControlError, MediaSafetyError, UserError } from './domain/errors.js';
import { isBotAdmin } from './domain/permissions.js';
import { diagnosticCode, diagnosticDetails, minimalDiagnosticDetails, parseDiagnosticCode } from './infra/diagnostics.js';
import type { SecretBox } from './infra/secrets.js';
import type { Store } from './infra/store.js';
import type { MediaService } from './media/service.js';
import { ConfigEditor } from './services/config-editor.js';
import { Moderation, type Punishment, punishmentLabels } from './services/moderation.js';
import { Panels } from './services/panels.js';
import { Polls } from './services/polls.js';
import { PostFlows } from './services/post-flows.js';
import { Posting } from './services/posting.js';
import { Reports } from './services/reports.js';
import { bugReportUrl, reportOperation } from './ui/bug-report.js';
import { button, card, colors, emptyMentions, help, payload, row } from './ui/components.js';
import {
  channelRestrictionView,
  type EditorSession,
  editorConfig,
  editorView,
  editSection,
  otherView,
  resumeConfirmationView,
  reuseSetupView,
  setupView,
} from './ui/editor.js';
import type { UIInteraction } from './ui/interaction.js';
import { input, postModal } from './ui/modals.js';
import { pollHelp } from './ui/poll.js';
import { type PreviewSession, previewView } from './ui/post.js';
import { reportView } from './ui/report.js';
import { Sessions } from './ui/sessions.js';
import type { TextRecoverySession } from './ui/text-recovery.js';

export class App {
  readonly posting: Posting;
  readonly panels: Panels;
  readonly moderation: Moderation;
  readonly editors = new Sessions<EditorSession>();
  readonly previews = new Sessions<PreviewSession>();
  readonly textRecoveries = new Sessions<TextRecoverySession>();
  readonly polls: Polls;
  readonly reports: Reports;
  readonly postFlows: PostFlows;
  readonly configEditor: ConfigEditor;
  constructor(
    readonly client: Client,
    readonly store: Store,
    readonly secrets: SecretBox,
    readonly media: MediaService,
  ) {
    this.posting = new Posting(store, secrets, async (guildId, channelId) => {
      const channel = await this.channel(guildId, channelId);
      return channel.isThread() ? channel.id : undefined;
    });
    this.panels = new Panels(client, store);
    this.moderation = new Moderation(store, this.posting);
    const respond = (interaction: UIInteraction, components: ContainerBuilder[]) => this.respond(interaction, components);
    this.reports = new Reports(client, store, (guildId, channelId, purpose) => this.channel(guildId, channelId, purpose), respond);
    this.polls = new Polls(client, store, respond);
    this.postFlows = new PostFlows(store, this.posting, this.panels, media, this.previews, this.textRecoveries, respond, (interaction) =>
      this.roles(interaction),
    );
    this.configEditor = new ConfigEditor(
      store,
      secrets,
      this.posting,
      this.editors,
      this.reports,
      (guildId, channelId, purpose) => this.channel(guildId, channelId, purpose),
      (interaction, channelId) => this.requireManager(interaction, channelId),
      respond,
      (interaction) => this.setupSourceRoles(interaction),
      (interaction, offset) => this.setupSources(interaction, offset),
    );
  }
  roles(interaction: UIInteraction): string[] {
    return interaction.member instanceof GuildMember ? [...interaction.member.roles.cache.keys()] : (interaction.member?.roles ?? []);
  }
  setupSourceRoles(interaction: UIInteraction): string[] | undefined {
    return isBotAdmin(interaction.user.id) || interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ? undefined : this.roles(interaction);
  }
  async setupSources(interaction: UIInteraction, offset = 0) {
    const sources = await this.store.savedSetups(interaction.guildId!, interaction.channelId!, offset, this.setupSourceRoles(interaction));
    return sources.map((source) => {
      const channel = this.client.channels?.cache.get(source.channelId);
      return { ...source, name: channel && 'name' in channel && typeof channel.name === 'string' ? channel.name : source.name };
    });
  }
  async requireManager(interaction: UIInteraction, channelId = interaction.channelId!): Promise<void> {
    if (isBotAdmin(interaction.user.id)) return;
    const settings = await this.store.settings(interaction.guildId!, channelId, true);
    if (
      interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
      this.roles(interaction).some((role) => settings.config.moderation.managerRoles.includes(role))
    )
      return;
    throw new UserError('サーバー管理権限、または設定された管理ロールが必要です。');
  }
  async channel(guildId: string, channelId: string, purpose = '操作先'): Promise<PostingChannel> {
    const channel = await this.client.channels.fetch(channelId).catch((error) => {
      if (error instanceof DiscordAPIError && [10003, 50001, 50013].includes(Number(error.code)))
        throw new UserError(`${purpose}（<#${channelId}>）を取得できません。チャンネルの存在とBotの閲覧権限を確認してください。`);
      throw error;
    });
    if (!isPostingChannel(channel) || channel.guild.id !== guildId)
      throw new UserError(
        `${purpose}（<#${channelId}>）には、このサーバーのテキスト・アナウンスチャンネルかスレッド（フォーラム内の投稿を含む）を指定してください。`,
      );
    if (channel.isThread() && !channel.parent && channel.parentId) await this.client.channels.fetch(channel.parentId);
    return channel;
  }
  async respond(interaction: UIInteraction, components: ContainerBuilder[]): Promise<void> {
    if (interaction.deferred || interaction.replied)
      await interaction.editReply({ components, flags: MessageFlags.IsComponentsV2, allowedMentions: emptyMentions });
    else await interaction.reply(payload(components));
  }
  async handle(interaction: Interaction): Promise<void> {
    if (!interaction.isRepliable()) return;
    try {
      if (!interaction.guildId || !interaction.channelId) throw new UserError('サーバーのテキストチャンネルで操作してください。');
      if (interaction.isChatInputCommand()) await this.command(interaction);
      else if (interaction.isMessageContextMenuCommand()) await this.context(interaction);
      else if (interaction.isModalSubmit()) await this.modal(interaction);
      else if (interaction.isButton() || interaction.isAnySelectMenu() || interaction.isMenuActionItem()) await this.component(interaction);
    } catch (error) {
      const occurredAt = new Date();
      let reportCode: string | undefined;
      let message = errorMessage(error);
      let title = '操作を確認してください';
      if (error instanceof ZodError)
        message = error.issues
          .map((issue) => issue.message)
          .slice(0, 3)
          .join('\n');
      if (!(error instanceof UserError) && !(error instanceof ZodError)) {
        title = '処理エラー';
        let code = diagnosticCode();
        let privateMode = true;
        try {
          privateMode = (await this.store.settings(interaction.guildId!, interaction.channelId!, true)).config.policy.retentionDays === 0;
        } catch {}
        const details = privateMode ? minimalDiagnosticDetails(error) : diagnosticDetails(error);
        const action = privateMode
          ? reportOperation(interaction)
          : interaction.isCommand()
            ? interaction.commandName
            : 'customId' in interaction
              ? interaction.customId
                  .split(':')
                  .filter((_, index) => index !== 1)
                  .join(':')
                  .slice(0, 100)
              : '不明';
        const guildId = privateMode && interaction.guildId ? this.secrets.fingerprint('diagnostic-guild', interaction.guildId) : interaction.guildId;
        const channelId = privateMode && interaction.channelId ? this.secrets.fingerprint('diagnostic-channel', interaction.channelId) : interaction.channelId;
        const interactionId = privateMode ? this.secrets.fingerprint('diagnostic-operation', interaction.id) : interaction.id;
        try {
          for (let attempt = 0; ; attempt++) {
            try {
              await this.store.saveDiagnostic(code, guildId, channelId, interactionId, action, details, privateMode);
              break;
            } catch (saveError) {
              if (attempt >= 4 || !(saveError instanceof Error) || (saveError as Error & { code?: string }).code !== '23505') throw saveError;
              code = diagnosticCode();
            }
          }
        } catch {
          console.error('エラー詳細のDB保存に失敗しました', { code });
        }
        console.error('操作を処理できませんでした', { code, action, interactionId, details });
        reportCode = code;
        message += `\n\nエラーID: \`${code}\``;
      }
      const view = card(title, message, colors.danger);
      if (!(error instanceof MediaSafetyError) && !(error instanceof FloodControlError) && !(error instanceof ZodError)) {
        view.addActionRowComponents(
          row(
            new ButtonBuilder()
              .setStyle(ButtonStyle.Link)
              .setLabel('バグを報告')
              .setURL(bugReportUrl(reportOperation(interaction), reportCode, occurredAt)),
          ),
        );
      }
      if (interaction.replied && !interaction.deferred) await interaction.followUp(payload([view])).catch(() => undefined);
      else await this.respond(interaction, [view]).catch(() => undefined);
    }
  }
  async command(interaction: import('discord.js').ChatInputCommandInteraction): Promise<void> {
    // 投稿系コマンドは設定照会より先にackする(3秒窓を超えるとUnknown interactionで失敗する)
    switch (interaction.commandName) {
      case 'post':
      case 'image':
      case 'url':
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        break;
      case 'vote':
        // 投票カードを元応答として投稿するため非公開deferにはしない (標準の「/voteを使用」表示を付ける)
        await interaction.deferReply();
        break;
    }
    const settings = await this.store.settings(interaction.guildId!, interaction.channelId!);
    switch (interaction.commandName) {
      case 'error': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
          throw new UserError('エラー詳細の確認にはサーバー管理権限が必要です。');
        const code = parseDiagnosticCode(interaction.options.getString('code', true));
        if (!code) throw new UserError('表示されたエラーIDを指定してください。');
        const record =
          (await this.store.diagnostic(code, interaction.guildId!)) ??
          (await this.store.diagnostic(code, this.secrets.fingerprint('diagnostic-guild', interaction.guildId!)));
        if (!record) throw new UserError('このサーバーの保存期間内のエラーが見つかりません。');
        await this.respond(interaction, [
          card(
            `エラー詳細: ${code}`,
            `操作: ${record.action}\n発生時刻: ${record.created_at.toISOString()}\n\n${record.details.slice(0, 3000).replaceAll('`', 'ˋ')}`,
            colors.warning,
          ),
        ]);
        return;
      }
      case 'setup':
      case 'settings': {
        await this.requireManager(interaction);
        const setup = interaction.commandName === 'setup';
        const scope = setup ? 'channel' : interaction.options.getString('scope') === 'guild' ? 'guild' : 'channel';
        if (scope === 'guild' && !isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
          throw new UserError('サーバー標準の変更にはサーバー管理権限が必要です。');
        const value = setup ? freshSetup() : scope === 'guild' ? settings.base : settings.overrides;
        const session: EditorSession = {
          owner: interaction.user.id,
          guildId: interaction.guildId!,
          channelId: interaction.channelId!,
          original: settings,
          scope,
          value: structuredClone(value),
          installing: setup,
          setupPage: setup ? 0 : undefined,
          setupAvatar: setup ? this.client.user?.displayAvatarURL({ size: 128 }) : undefined,
        };
        if (setup) {
          session.setupSources = await this.setupSources(interaction);
          session.choosingSetup = session.setupSources.length > 0;
          if (session.setupSources.some((source) => source.channelId === session.channelId)) {
            session.reuseSource = session.channelId;
            session.value = structuredClone(settings.config);
          }
        }
        session.resumeConfirmation = !setup && scope === 'channel' && !settings.enabled;
        const id = this.editors.create(session);
        await this.respond(
          interaction,
          session.resumeConfirmation
            ? resumeConfirmationView(id)
            : session.choosingSetup
              ? reuseSetupView(id, session)
              : setup
                ? setupView(id, session)
                : editorView(id, session),
        );
        return;
      }
      case 'help':
        await this.respond(interaction, [help(settings.config)]);
        return;
      case 'stop': {
        await this.requireManager(interaction);
        await this.store.disable(interaction.guildId!, interaction.channelId!);
        const channel = await this.channel(interaction.guildId!, interaction.channelId!);
        const stopped = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
        if (stopped.panelId)
          await channel.messages
            .edit(stopped.panelId, {
              content: null,
              embeds: [],
              components: [card('匿名投稿は停止中です', '管理者が受付を再開するまで投稿できません。', colors.warning)],
              flags: MessageFlags.IsComponentsV2,
            })
            .catch(() => undefined);
        await this.respond(interaction, [
          card('受付を停止しました', '過去の投稿の本人操作は引き続き利用できます。再開は /setup または案内の編集から行えます。', colors.success),
        ]);
        return;
      }
      case 'vote':
        await this.polls.vote(interaction);
        return;
      case 'mine':
        await this.postFlows.mine(interaction);
        return;
      case 'reports': {
        await this.requireManager(interaction);
        const reports = await this.store.openReports(interaction.guildId!, interaction.channelId!);
        const view = card(
          '未対応の通報',
          reports.length ? '確認する通報を選んでください。投稿者の実名は表示しません。' : '未対応の通報はありません。',
          reports.length ? colors.warning : colors.info,
        );
        if (reports.length)
          view.addActionRowComponents(
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
              new StringSelectMenuBuilder()
                .setCustomId('reports:select')
                .setPlaceholder('通報を選ぶ')
                .addOptions(
                  reports.map((report) => ({
                    label: `${report.count}件 · ${report.content.slice(0, 60) || '画像投稿'}`,
                    description: report.reason.trim().slice(0, 80) || '理由の記載なし',
                    value: report.message_id,
                  })),
                ),
            ),
          );
        await this.respond(interaction, [view]);
        return;
      }
      case 'post': {
        await this.postFlows.send(interaction, interaction.options.getString('text', true), []);
        return;
      }
      case 'image': {
        if (!settings.enabled || !settings.config.content.images) throw new UserError('このチャンネルでは画像投稿を利用できません。');
        const attachment = interaction.options.getAttachment('file') ?? interaction.options.getAttachment('attachment');
        if (!attachment) throw new UserError('投稿するファイルを添付してください。');
        await this.posting.preflight(
          {
            guildId: interaction.guildId!,
            channelId: interaction.channelId!,
            userId: interaction.user.id,
            operationId: interaction.id,
            text: interaction.options.getString('text') ?? interaction.options.getString('content') ?? '',
          },
          settings.config,
        );
        const files = await this.media.attachments([attachment.url], settings.config, interaction.guildId!);
        await this.postFlows.send(interaction, interaction.options.getString('text') ?? interaction.options.getString('content') ?? '', files);
        return;
      }
      case 'panel': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
        if (!settings.enabled || !settings.webhook) throw new UserError('このチャンネルには匿名投稿が設置されていません。/setup から設置してください。');
        await this.panels.restore(interaction.guildId!, interaction.channelId!);
        const after = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
        if (after.panelId && after.panelId !== settings.panelId)
          await this.respond(interaction, [card('案内を再送しました', '案内はチャンネルの最下部にあります。', colors.success)]);
        else if (after.panelId)
          await this.respond(interaction, [card('案内はあります', '案内は最後に送った位置にあります。新しい投稿のたびに最下部へ移動します。', colors.info)]);
        else await this.respond(interaction, [card('案内を確認できませんでした', '手元で /setup から再設置してください。', colors.warning)]);
        return;
      }
      case 'url': {
        await this.postFlows.prepareUrl(interaction, interaction.options.getString('link', true), interaction.options.getString('text') ?? '');
        return;
      }
    }
  }
  async auditPanels(filter?: (guildId: string) => boolean): Promise<void> {
    for (const { guildId, channelId } of await this.store.configuredPanels()) {
      if (filter && !filter(guildId)) continue;
      await this.panels.restore(guildId, channelId).catch(() => console.error(`起動時の案内確認に失敗しました(チャンネル:${channelId})`));
    }
  }
  async component(
    interaction: import('discord.js').ButtonInteraction | import('discord.js').AnySelectMenuInteraction | import('discord.js').MenuActionItemInteraction,
  ): Promise<void> {
    const [prefix, id, action] = interaction.customId.split(':');
    if (prefix === 'pollhelp' && interaction.isButton()) {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      // 投票チャンネル固有のルール設定がなければ、匿名つぶやきパネルのチャンネル設定を引き継ぐ
      let config = settings.config;
      if (!settings.overrides.policy?.rules) {
        const panel = (await this.store.configuredPanels())
          .filter((p) => p.guildId === interaction.guildId)
          .sort((a, b) => a.channelId.localeCompare(b.channelId, undefined, { numeric: true }))[0];
        if (panel && panel.channelId !== interaction.channelId) {
          config = (await this.store.settings(interaction.guildId!, panel.channelId, true)).config;
        }
      }
      await this.respond(interaction, [pollHelp(config)]);
      return;
    }
    if ((prefix === 'pollvote' || prefix === 'pollcancel' || prefix === 'pollend') && id && interaction.isButton()) {
      await this.polls.pollAction(interaction, id);
      return;
    }
    if (prefix === 'blocked' && id && interaction.isButton()) {
      const session = this.postFlows.recovery(interaction, id);
      if (action === 'edit') {
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`blocked:${id}:submit`)
            .setTitle('文字を編集')
            .addLabelComponents(input('text', '本文', session.text, session.maxLength, true, false)),
        );
      } else if (action === 'mask') {
        session.busy = true;
        try {
          await interaction.deferUpdate();
          const settings = await this.store.settings(session.guildId, session.channelId, true);
          await this.postFlows.retryText(interaction, id, session, maskBlockedWords(session.text, settings.config.policy.blockedWords));
        } finally {
          session.busy = false;
        }
      }
      return;
    }
    if (prefix === 'post') {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (id === 'help') {
        await this.respond(interaction, [help(settings.config)]);
        return;
      }
      if (!settings.enabled) throw new UserError('このチャンネルの匿名投稿は現在停止しています。');
      if (id !== 'text' && id !== 'image' && id !== 'url') return;
      if (!settings.config.content[id === 'image' ? 'images' : id === 'url' ? 'urls' : 'text']) throw new UserError('この投稿方法は現在無効です。');
      await interaction.showModal(postModal(id, settings.config));
      return;
    }
    if (prefix === 'cfg' && id && action) {
      await this.configEditor.configure(interaction, id, action);
      return;
    }
    if (prefix === 'preview' && id && action) {
      const session = this.previews.get(id, interaction.user.id, interaction.guildId!);
      if (session.sending) throw new UserError('この投稿は送信処理中です。');
      if (action === 'select' && interaction.isStringSelectMenu()) {
        session.selected = interaction.values.map(Number).filter((index) => Number.isInteger(index) && index >= 0 && index < session.files.length);
        const settings = await this.store.settings(session.guildId, session.channelId, true);
        await interaction.update({ components: previewView(id, session, settings.config.content.caption), allowedMentions: emptyMentions });
        return;
      }
      if (action === 'cancel') {
        this.previews.delete(id);
        await interaction.update({ components: [card('投稿をキャンセルしました', '画像は公開されていません。')], attachments: [] });
        return;
      }
      if (action === 'edit') {
        const settings = await this.store.settings(session.guildId, session.channelId);
        if (!settings.config.content.caption) throw new UserError('このチャンネルでは説明文を付けられません。');
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`caption:${id}`)
            .setTitle('説明文を変更')
            .addLabelComponents(input('text', '説明文（任意）', session.text, 1800, true, false)),
        );
        return;
      }
      if (action === 'send') {
        session.sending = true;
        await interaction.deferUpdate();
        try {
          await this.postFlows.send(
            interaction,
            session.text,
            session.selected.map((index) => session.files[index]!),
            session.source,
            session.replyTo,
            session.videoLinks,
          );
          this.previews.delete(id);
        } catch (error) {
          session.sending = false;
          throw error;
        }
        return;
      }
    }
    if (prefix === 'recover' && interaction.isStringSelectMenu()) {
      await interaction.deferUpdate();
      const link = await this.posting.reconcile(interaction.guildId!, interaction.channelId!, interaction.user.id, interaction.values[0]!);
      await this.respond(interaction, [card('送信を確認しました', `[投稿を開く](${link})\n/mine から編集・削除できます。`, colors.success)]);
      return;
    }
    if (prefix === 'own' && id && action) {
      const post = await this.posting.own(interaction.guildId!, interaction.channelId!, id, interaction.user.id);
      if (action === 'delete') {
        const confirm = card('この投稿を削除しますか？', '公開中の投稿を削除します。すでに通報された内容は保存期限まで保持されます。', colors.warning);
        confirm.addActionRowComponents(row(button(`own:${id}:confirm`, '削除する', ButtonStyle.Danger), button(`own:${id}:cancel`, 'キャンセル')));
        await this.respond(interaction, [confirm]);
        return;
      }
      if (action === 'confirm') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await this.posting.remove(interaction.guildId!, interaction.channelId!, id, interaction.user.id);
        await this.respond(interaction, [card('削除しました', '投稿は公開チャンネルから削除されました。', colors.success)]);
        return;
      }
      if (action === 'edit') {
        const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
        if (post.media.length && !settings.config.content.caption) throw new UserError('このチャンネルでは画像に説明文を付けられません。');
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`selfedit:${id}`)
            .setTitle('自分の投稿を編集')
            .addLabelComponents(input('text', '本文', post.content, post.layout === 'legacy' ? 2000 : 1800, true, false)),
        );
        return;
      }
      if (action === 'cancel') {
        await this.respond(interaction, [card('キャンセルしました', '投稿は変更されていません。')]);
        return;
      }
    }
    if (prefix === 'mine' && interaction.isStringSelectMenu()) {
      const message = interaction.values[0]!;
      const post = await this.posting.own(interaction.guildId!, interaction.channelId!, message, interaction.user.id);
      const result = card(
        '自分の投稿',
        `${post.content.slice(0, 1000) || '画像投稿'}\n[投稿を開く](https://discord.com/channels/${interaction.guildId}/${interaction.channelId}/${message})`,
      );
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      result.addActionRowComponents(
        row(
          ...(post.media.length && !settings.config.content.caption ? [] : [button(`own:${message}:edit`, '編集')]),
          button(`own:${message}:delete`, '削除', ButtonStyle.Danger),
        ),
      );
      await interaction.update({ components: [result], allowedMentions: emptyMentions });
      return;
    }
    if (prefix === 'reports' && interaction.isStringSelectMenu()) {
      await this.requireManager(interaction);
      const report = (await this.store.openReports(interaction.guildId!, interaction.channelId!)).find((item) => item.message_id === interaction.values[0]);
      if (!report) throw new UserError('この通報は対応済みか保存期限を過ぎています。');
      const detail = await this.store.reportDetail(interaction.guildId!, interaction.channelId!, report.message_id);
      if (!detail) throw new UserError('この通報は対応済みか保存期限を過ぎています。');
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      const view = reportView(detail, !!settings.config.moderation.allowChannelRestriction);
      await interaction.update({ components: [view], allowedMentions: emptyMentions });
      return;
    }
    if (prefix === 'punish' && id && action) {
      const channelId = interaction.customId.split(':')[3]!;
      await this.requireManager(interaction, channelId);
      if (!Object.hasOwn(punishmentLabels, action)) throw new UserError('処罰操作を確認してください。');
      await interaction.showModal(
        new ModalBuilder()
          .setCustomId(`punishconfirm:${id}:${action}:${channelId}`)
          .setTitle(`${punishmentLabels[action as Punishment]}を実行しますか？`)
          .addLabelComponents(input('reason', '理由（任意・確定すると実行します）', '', 500, true, false)),
      );
      return;
    }
    if ((prefix === 'mod' || prefix === 'moderate') && id && action) {
      const targetChannel = interaction.customId.split(':')[3]!;
      await this.requireManager(interaction, targetChannel);
      if (prefix === 'mod' && action !== 'resolve') {
        const view = card(
          action === 'delete' ? '投稿を削除しますか？' : '匿名機能を利用停止にしますか？',
          action === 'delete'
            ? '公開投稿を削除します。通報された証拠は保存期限まで保持します。'
            : 'このサーバーの匿名投稿を24時間利用停止にします。サーバーのBANやタイムアウトは実行しません。',
          colors.warning,
        );
        view.addActionRowComponents(
          row(button(`moderate:${id}:${action}:${targetChannel}`, '実行する', ButtonStyle.Danger), button(`dismiss:confirm`, 'キャンセル')),
        );
        await this.respond(interaction, [view]);
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (action === 'delete') {
        await this.posting.remove(interaction.guildId!, targetChannel, id);
        await this.store.resolveReport(interaction.guildId!, id, interaction.user.id);
      } else if (action === 'restrict') await this.store.restrict(interaction.guildId!, id, interaction.user.id, 24);
      else if (action === 'resolve') await this.store.resolveReport(interaction.guildId!, id, interaction.user.id);
      else return;
      await this.respond(interaction, [
        card(
          '対応を記録しました',
          action === 'restrict'
            ? 'このサーバーの匿名機能を24時間利用停止にしました。'
            : action === 'delete'
              ? '投稿を削除しました。'
              : '通報を対応済みにしました。',
          colors.success,
        ),
      ]);
      const settings = await this.store.settings(interaction.guildId!, targetChannel);
      if (settings.config.moderation.logChannel) {
        const channel = await this.channel(interaction.guildId!, settings.config.moderation.logChannel);
        await channel.send(payload([card('匿名投稿の対応', `操作: ${action}\n担当: <@${interaction.user.id}>\n投稿ID: ${id}`)], false));
      }
    }
    if (prefix === 'dismiss') {
      await this.respond(interaction, [card('キャンセルしました', '処置は実行されていません。')]);
      return;
    }
  }
  async modal(interaction: ModalSubmitInteraction): Promise<void> {
    const [prefix, id, action] = interaction.customId.split(':');
    const field = (name: string) => interaction.fields.getTextInputValue(name);
    const selected = (name: string) =>
      interaction.fields.fields.get(name)?.type === ComponentType.StringSelect ? (interaction.fields.getStringSelectValues(name)[0] ?? '') : field(name);
    if (prefix === 'blocked' && id && action === 'submit') {
      const session = this.postFlows.recovery(interaction, id);
      session.busy = true;
      try {
        await interaction.deferUpdate();
        await this.postFlows.retryText(interaction, id, session, field('text'));
      } finally {
        session.busy = false;
      }
      return;
    }
    if (prefix === 'submit' || prefix === 'reply' || prefix === 'replyimage' || prefix === 'replyurl') {
      // 設定照会より先にackする(3秒窓対策)
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      const kind = prefix === 'reply' ? 'text' : prefix === 'replyimage' ? 'image' : prefix === 'replyurl' ? 'url' : id;
      const content = interaction.fields.fields.has('text') ? field('text') : '';
      if (kind === 'url') {
        await this.postFlows.prepareUrl(interaction, field('url'), content, prefix === 'replyurl' ? id : undefined);
        return;
      }
      if (kind === 'image' && !settings.config.content.images) throw new UserError('このチャンネルではファイルの直接添付を利用できません。');
      await this.posting.preflight(
        { guildId: interaction.guildId!, channelId: interaction.channelId!, userId: interaction.user.id, operationId: interaction.id, text: content },
        settings.config,
      );
      const files =
        kind === 'image'
          ? await this.media.attachments(
              [...interaction.fields.getUploadedFiles('files', true).values()].map((file) => file.url),
              settings.config,
              interaction.guildId!,
            )
          : [];
      await this.postFlows.send(interaction, content, files, undefined, prefix === 'reply' || prefix === 'replyimage' ? id : undefined);
      return;
    }
    if (prefix === 'selfedit' && id) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.postFlows.editPost(interaction, id, field('text'));
      return;
    }
    if (prefix === 'report' && id) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.reports.report(interaction, id, field('reason'));
      return;
    }
    if (prefix === 'punishconfirm' && id && action) {
      const channelId = interaction.customId.split(':')[3]!;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.requireManager(interaction, channelId);
      const guild = await this.client.guilds.fetch(interaction.guildId!);
      const reason = field('reason').trim();
      const result = await this.moderation.execute(guild, channelId, id, interaction.user.id, action as Punishment, reason);
      const settings = await this.store.settings(interaction.guildId!, channelId, true);
      let warning = result.warning;
      if (result.report.notificationId && settings.config.moderation.reportChannel) {
        try {
          const destination = await this.channel(interaction.guildId!, settings.config.moderation.reportChannel);
          await destination.messages.edit(result.report.notificationId, {
            content: null,
            embeds: [],
            components: [reportView(result.report, !!settings.config.moderation.allowChannelRestriction, punishmentLabels[action as Punishment])],
            flags: MessageFlags.IsComponentsV2,
            allowedMentions: emptyMentions,
          });
        } catch {
          warning += '\n対応は記録済みですが、通報通知の表示を更新できませんでした。';
        }
      }
      if (action !== 'none' && settings.config.moderation.logChannel) {
        const punishment =
          action === 'ban'
            ? 'サーバーBANを実施しました。'
            : action === 'timeout'
              ? '一か月タイムアウトを実施しました。'
              : '匿名投稿の利用をこのチャンネルで無期限停止しました。';
        const removal =
          action === 'restrict' ? '' : result.warning ? '\n(対象メッセージを自動削除できませんでした)' : '\n(対象メッセージは自動削除されています)';
        const content = `**❌匿名つぶやき処罰通知❌**\n\n**対象番号：**匿名${String(result.report.anonymousId).padStart(3, '0')}\n**処罰理由：**${reason || '未記入'}\n${punishment}\n**元メッセージ：**[匿名つぶやき](https://discord.com/channels/${interaction.guildId}/${channelId}/${id})${removal}`;
        try {
          const destination = await this.channel(interaction.guildId!, settings.config.moderation.logChannel);
          await destination.send({ content, allowedMentions: emptyMentions });
        } catch {
          warning += '\n処罰ログを送信できませんでした。';
        }
      }
      await this.respond(interaction, [
        card(
          '対応を記録しました',
          `${punishmentLabels[action as Punishment]}で処理を終了しました。${warning ? `\n${warning}` : ''}`,
          warning ? colors.warning : colors.success,
        ),
      ]);
      return;
    }
    if (prefix === 'caption' && id) {
      await this.postFlows.updateCaption(interaction, id, field('text'));
      return;
    }
    if (prefix === 'edit' && id && action) {
      const session = this.editors.get(id, interaction.user.id, interaction.guildId!);
      await this.requireManager(interaction, session.channelId);
      if (session.scope === 'guild' && !isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        throw new UserError('サーバー標準の変更にはサーバー管理権限が必要です。');
      const copy = structuredClone(session);
      if (session.resumeConfirmation) throw new UserError('先に匿名投稿の再開を確認してください。');
      switch (action) {
        case 'restrictionrelease': {
          const userId = field('userId').trim();
          if (!/^[1-9]\d{16,19}$/.test(userId)) throw new UserError('ユーザーのDiscord IDを指定してください。');
          await this.store.releaseChannelRestriction(session.guildId, session.channelId, userId, interaction.user.id);
          const view = channelRestrictionView(id, session, '利用停止を解除しました。');
          if (interaction.isFromMessage()) await interaction.update({ components: view, allowedMentions: emptyMentions });
          else await this.respond(interaction, view);
          return;
        }
        case 'display': {
          const repost = selected('repost').trim().toLowerCase();
          const urlAutoLabel = selected('urlAutoLabel').trim().toLowerCase();
          if ([repost, urlAutoLabel].some((value) => !['on', 'off'].includes(value))) throw new UserError('切り替え項目を選択してください。');
          editSection(copy, 'panel', { style: 'v2', repost: repost === 'on', metadata: false, urlAutoLabel: urlAutoLabel === 'on' });
          break;
        }
        case 'caption': {
          const value = selected('caption');
          if (!['on', 'off'].includes(value)) throw new UserError('説明文の許可を選択してください。');
          editSection(copy, 'content', { caption: value === 'on' });
          break;
        }
        case 'styles': {
          const changes = Object.fromEntries(['text', 'image', 'url', 'help'].map((kind) => [`${kind}Style`, selected(`${kind}Style`).trim().toLowerCase()]));
          editSection(copy, 'panel', changes);
          break;
        }
        case 'emojis': {
          const changes = Object.fromEntries(['text', 'image', 'url', 'help'].map((kind) => [`${kind}Emoji`, field(`${kind}Emoji`).trim()]));
          editSection(copy, 'panel', changes);
          break;
        }
        case 'appearance': {
          const current = editorConfig(copy).panel.color ?? null;
          const clear = interaction.fields.fields.has('clearColor') && selected('clearColor') === 'on';
          const picked = interaction.fields.getPickedColor('color');
          editSection(copy, 'panel', {
            title: field('title'),
            description: field('description'),
            color: clear ? null : (picked ?? current),
            footer: field('footer'),
          });
          break;
        }
        case 'images':
          editSection(copy, 'panel', { image: field('image'), thumbnail: field('thumbnail') });
          break;
        case 'labels':
          editSection(copy, 'panel', {
            textLabel: field('textLabel'),
            imageLabel: field('imageLabel'),
            urlLabel: field('urlLabel'),
            helpLabel: field('helpLabel'),
            ...(field('urlLabel') !== editorConfig(copy).panel.urlLabel ? { urlAutoLabel: false } : {}),
          });
          break;
        case 'rules':
          editSection(copy, 'policy', { rules: field('rules'), rulesUrl: field('rulesUrl') });
          break;
        case 'urlcleanup':
        case 'references': {
          const name = action === 'urlcleanup' ? 'cleanUrls' : 'linkReferences';
          const value = selected(name);
          if (!['on', 'off'].includes(value)) throw new UserError('有効・無効を選択してください。');
          editSection(copy, 'policy', { [name]: value === 'on' });
          break;
        }
        case 'limitsbasic':
          editSection(copy, 'policy', { cooldown: Number(field('cooldown')) });
          editSection(copy, 'moderation', { reportThreshold: Number(field('threshold')) });
          break;
        case 'spam':
          editSection(copy, 'policy', {
            postsPerMinute: Number(field('posts')),
            charsPerMinute: Number(field('chars60')),
            charsPerFiveMinutes: Number(field('chars300')),
            spamTimeoutMinutes: Number(field('timeout')),
            duplicateSeconds: Number(field('duplicate')),
          });
          break;
        case 'identity': {
          if (!['on', 'off'].includes(selected('showId').toLowerCase())) throw new UserError('匿名IDの表示を選択してください。');
          editSection(copy, 'identity', { showId: selected('showId').toLowerCase() === 'on', minutes: Number(field('minutes')) });
          editSection(copy, 'policy', { retentionDays: parseRetention(field('retention')), reportRetentionDays: parseRetention(field('reportRetention')) });
          break;
        }
        case 'filter':
          editSection(copy, 'policy', {
            blockedWords: field('words')
              .split('\n')
              .map((value) => value.trim())
              .filter(Boolean),
            blockedDomains: field('domains')
              .split('\n')
              .map((value) => value.trim().toLowerCase())
              .filter(Boolean),
          });
          break;
        case 'import': {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const attachment = interaction.fields.getUploadedFiles('template', true).first();
          if (!attachment || attachment.size > 64 * 1024) throw new UserError('64KB以内の設定JSONを添付してください。');
          const result = await this.media.http.get(attachment.url, 64 * 1024);
          let imported: unknown;
          try {
            imported = JSON.parse(result.data.toString('utf8'));
          } catch {
            throw new UserError('JSONファイルの形式を確認してください。');
          }
          const overrides = importTemplate(imported, session.original.base);
          copy.value = session.scope === 'guild' ? resolveConfig(session.original.base, overrides) : overrides;
          session.value = copy.value;
          await this.respond(interaction, editorView(id, session));
          return;
        }
        default:
          return;
      }
      session.value = copy.value;
      if (interaction.isFromMessage())
        await interaction.update({ components: session.returnToOther ? otherView(id, session) : editorView(id, session), allowedMentions: emptyMentions });
    }
  }
  async context(interaction: import('discord.js').MessageContextMenuCommandInteraction): Promise<void> {
    const id = interaction.targetId;
    if (interaction.commandName === '埋め込みを編集（Admin）') {
      await this.requireManager(interaction);
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (settings.panelId !== id) throw new UserError('このBotが設置した匿名投稿の案内を選択してください。');
      const session: EditorSession = {
        owner: interaction.user.id,
        guildId: interaction.guildId!,
        channelId: interaction.channelId!,
        scope: 'channel',
        original: settings,
        value: structuredClone(settings.overrides),
        installing: false,
        resumeConfirmation: !settings.enabled,
      };
      const key = this.editors.create(session);
      await this.respond(interaction, session.resumeConfirmation ? resumeConfirmationView(key) : editorView(key, session));
      return;
    }
    const post = await this.store.post(interaction.guildId!, interaction.channelId!, id);
    if (!post) throw new UserError('このBotの保存期間内の匿名投稿を選択してください。');
    const settings = await this.store.settings(interaction.guildId!, interaction.channelId!);
    if (interaction.commandName === 'メッセージに返信') {
      const kind = settings.config.content.text ? 'text' : settings.config.content.images ? 'image' : settings.config.content.urls ? 'url' : null;
      if (!kind) throw new UserError('このチャンネルでは返信に使える投稿方法がありません。');
      const prefix = kind === 'text' ? 'reply' : kind === 'image' ? 'replyimage' : 'replyurl';
      await interaction.showModal(postModal(kind, settings.config, `${prefix}:${id}`));
      return;
    }
    if (interaction.commandName === '匿名つぶやき通報') {
      if (!settings.config.moderation.reportChannel) throw new UserError('このサーバーの通報先がまだ設定されていません。管理者に連絡してください。');
      await interaction.showModal(
        new ModalBuilder()
          .setCustomId(`report:${id}`)
          .setTitle('投稿を通報')
          .addLabelComponents(input('reason', '通報の理由（任意）', '', 1000, true, false)),
      );
      return;
    }
    await this.posting.own(interaction.guildId!, interaction.channelId!, id, interaction.user.id);
    if (interaction.commandName === 'メッセージを編集') {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (post.media.length && !settings.config.content.caption) throw new UserError('このチャンネルでは画像に説明文を付けられません。');
      await interaction.showModal(
        new ModalBuilder()
          .setCustomId(`selfedit:${id}`)
          .setTitle('自分の投稿を編集')
          .addLabelComponents(input('text', '本文', post.content, post.layout === 'legacy' ? 2000 : 1800, true, false)),
      );
      return;
    }
    const confirm = card('この投稿を削除しますか？', '削除後も、すでに通報された内容は保存期限まで保持されます。', colors.warning);
    confirm.addActionRowComponents(row(button(`own:${id}:confirm`, '削除する', ButtonStyle.Danger), button(`own:${id}:cancel`, 'キャンセル')));
    await this.respond(interaction, [confirm]);
  }
}
