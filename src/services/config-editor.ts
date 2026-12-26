import { AttachmentBuilder, type ContainerBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import type { PostingChannel } from '../domain/channels.js';
import { allowsDirectPosts, type Config, defaultPanelDescription, defaults, exportTemplate, freshSetup, isDefaultPanelDescription } from '../domain/config.js';
import { UserError } from '../domain/errors.js';
import { isBotAdmin } from '../domain/permissions.js';
import type { SecretBox } from '../infra/secrets.js';
import type { SavedSetup, Store } from '../infra/store.js';
import { card, colors, emptyMentions, panelPayload } from '../ui/components.js';
import {
  backupsView,
  buttonSettingsView,
  channelRestrictionView,
  type EditorSession,
  editorConfig,
  editorModal,
  editorView,
  editSection,
  managementView,
  otherView,
  resetConfirmationView,
  reuseSetupView,
  safetyView,
  setupView,
} from '../ui/editor.js';
import type { UIInteraction } from '../ui/interaction.js';
import type { Sessions } from '../ui/sessions.js';
import type { Posting } from './posting.js';
import type { Reports } from './reports.js';

type Respond = (interaction: UIInteraction, components: ContainerBuilder[]) => Promise<void>;
type ChannelFn = (guildId: string, channelId: string, purpose?: string) => Promise<PostingChannel>;

export class ConfigEditor {
  constructor(
    private readonly store: Store,
    private readonly secrets: SecretBox,
    private readonly posting: Posting,
    private readonly editors: Sessions<EditorSession>,
    private readonly reports: Reports,
    private readonly channel: ChannelFn,
    private readonly requireManager: (interaction: UIInteraction, channelId?: string) => Promise<void>,
    private readonly respond: Respond,
    private readonly setupSourceRoles: (interaction: UIInteraction) => string[] | undefined,
    private readonly setupSources: (interaction: UIInteraction, offset?: number) => Promise<SavedSetup[]>,
  ) {}

  async backupSource(interaction: UIInteraction, session: EditorSession, id: string) {
    const backup = session.backups?.slice(0, 25).find((item) => item.id === id);
    if (!backup) throw new UserError('一覧にあるバックアップを選択してください。');
    if (backup.channelId === null) {
      if (!isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        throw new UserError('サーバー標準のバックアップにはサーバー管理権限が必要です。');
    } else await this.requireManager(interaction, backup.channelId);
    return backup;
  }

  async configure(
    interaction: import('discord.js').ButtonInteraction | import('discord.js').AnySelectMenuInteraction | import('discord.js').MenuActionItemInteraction,
    id: string,
    action: string,
  ): Promise<void> {
    if (action === 'tools' && interaction.isStringSelectMenu()) {
      const selected = interaction.values[0];
      if (!selected || !['management', 'filter', 'export', 'import'].includes(selected)) throw new UserError('設定する項目を選択してください。');
      action = selected;
    }
    const session = this.editors.get(id, interaction.user.id, interaction.guildId!);
    await this.requireManager(interaction, session.channelId);
    if (session.scope === 'guild' && !isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
      throw new UserError('サーバー標準の変更にはサーバー管理権限が必要です。');
    if (action === 'other') session.returnToOther = true;
    if (action === 'back') session.returnToOther = false;
    if (action === 'resumeconfirm') {
      if (!session.resumeConfirmation) throw new UserError('再開の確認画面から操作してください。');
      session.resumeConfirmation = false;
      session.installing = true;
      session.resuming = true;
      await interaction.update({ components: editorView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (session.resumeConfirmation && action !== 'cancel') throw new UserError('先に匿名投稿の再開を確認してください。');
    if (!action.startsWith('restore')) {
      session.pendingRevision = undefined;
      session.selectedBackup = undefined;
      session.deletingBackup = false;
    }
    if (action.startsWith('restore')) {
      if (action === 'restorecancel') {
        session.pendingRevision = undefined;
        session.selectedBackup = undefined;
        session.deletingBackup = false;
        await interaction.update({
          components: session.choosingSetup
            ? reuseSetupView(id, session)
            : session.setupPage !== undefined
              ? setupView(id, session)
              : session.returnToOther
                ? otherView(id, session)
                : editorView(id, session),
          allowedMentions: emptyMentions,
        });
        return;
      }
      if (action === 'restoreapply') {
        if (!session.selectedBackup || !session.pendingRevision) throw new UserError('設定バックアップの確認画面から選択してください。');
        const backup = await this.backupSource(interaction, session, session.selectedBackup);
        const saved = await this.store.settingsBackup(session.guildId, backup.channelId, session.selectedBackup);
        if (!saved) throw new UserError('バックアップは削除済みか、保存期限切れです。一覧を開き直してください。');
        editorConfig({ ...session, value: saved });
        session.value = saved;
        session.pendingRevision = undefined;
        session.selectedBackup = undefined;
        session.deletingBackup = false;
        session.choosingSetup = false;
        if (session.setupPage !== undefined || (session.installing && !session.resuming)) session.setupPage = 2;
        await interaction.update({
          components: session.setupPage !== undefined ? setupView(id, session) : session.returnToOther ? otherView(id, session) : editorView(id, session),
          allowedMentions: emptyMentions,
        });
        return;
      }
      if (action === 'restore') {
        session.backupCursors = [];
        session.selectedBackup = undefined;
        session.pendingRevision = undefined;
        session.deletingBackup = false;
      } else if (action === 'restoreprev' || action === 'restorenext') {
        session.backupCursors ??= [];
        if (action === 'restorenext') {
          if ((session.backups?.length ?? 0) <= 25) throw new UserError('次のページはありません。');
          session.backupCursors.push(session.backups![24]!.id);
        } else session.backupCursors.pop();
        session.selectedBackup = undefined;
        session.pendingRevision = undefined;
        session.deletingBackup = false;
      } else if (action === 'restoreselect' && interaction.isStringSelectMenu()) {
        const selected = interaction.values[0];
        if (!selected) throw new UserError('一覧にあるバックアップを選択してください。');
        const backup = await this.backupSource(interaction, session, selected);
        const saved = await this.store.settingsBackup(session.guildId, backup.channelId, selected);
        if (!saved) throw new UserError('バックアップは削除済みか、保存期限切れです。一覧を開き直してください。');
        editorConfig({ ...session, value: saved });
        session.selectedBackup = selected;
        session.pendingRevision = saved;
        session.deletingBackup = false;
      } else if (action === 'restoredelete' || action === 'restoredeleteconfirm' || action === 'restoredeletecancel') {
        if (!session.selectedBackup || !session.pendingRevision) throw new UserError('先に削除するバックアップを選択してください。');
        if (action === 'restoredeleteconfirm') {
          if (!session.deletingBackup) throw new UserError('バックアップの削除確認画面を開いてください。');
          const backup = await this.backupSource(interaction, session, session.selectedBackup);
          await this.store.deleteSettingsBackup(session.guildId, backup.channelId, session.selectedBackup);
          session.pendingRevision = undefined;
          session.selectedBackup = undefined;
          session.deletingBackup = false;
        } else session.deletingBackup = action === 'restoredelete';
      } else throw new UserError('設定バックアップの一覧を開き直してください。');
      session.backups = await this.store.settingsBackups(session.guildId, this.setupSourceRoles(interaction), session.backupCursors?.at(-1));
      await interaction.update({ components: backupsView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (['newsetup', 'reusesource', 'reuseapply', 'reuseedit', 'reuseprev', 'reusenext'].includes(action)) {
      if (!session.choosingSetup) throw new UserError('保存済み設定の選択画面を開き直してください。');
      if (action === 'newsetup') {
        session.value = freshSetup();
        session.choosingSetup = false;
        session.reuseSource = undefined;
        session.setupPage = 0;
      } else if (action === 'reuseprev' || action === 'reusenext') {
        const page = session.setupSourcePage ?? 0;
        if (action === 'reusenext' && (session.setupSources?.length ?? 0) <= 25) throw new UserError('次の候補はありません。');
        session.setupSourcePage = Math.max(0, page + (action === 'reusenext' ? 1 : -1));
        session.setupSources = await this.setupSources(interaction, session.setupSourcePage * 25);
      } else if (action === 'reusesource' && interaction.isStringSelectMenu()) {
        const source = interaction.values[0];
        if (!source || !session.setupSources?.slice(0, 25).some((item) => item.channelId === source)) throw new UserError('候補にある設定を選んでください。');
        await this.requireManager(interaction, source);
        const config = await this.store.savedSetup(session.guildId, source);
        if (!config) throw new UserError('保存済みの設定が見つかりません。/setupから開き直してください。');
        session.value = config;
        session.reuseSource = source;
      } else if (action === 'reuseapply' || action === 'reuseedit') {
        if (!session.reuseSource) throw new UserError('使いたい設定を選んでください。');
        await this.requireManager(interaction, session.reuseSource);
        if (action === 'reuseapply') {
          await interaction.deferUpdate();
          await this.saveEditor(interaction, id, session);
          return;
        }
        session.choosingSetup = false;
        session.setupPage = 2;
      }
      await interaction.update({ components: session.choosingSetup ? reuseSetupView(id, session) : setupView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (!['reset', 'resetconfirm', 'resetcancel'].includes(action)) session.resetConfirmation = false;
    if (action === 'reset') {
      session.resetConfirmation = true;
      await interaction.update({ components: resetConfirmationView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (action === 'resetconfirm' || action === 'resetcancel') {
      if (action === 'resetconfirm') {
        if (!session.resetConfirmation) throw new UserError('先に「標準に戻す」または「初期値に戻す」から確認画面を開いてください。');
        session.value = session.scope === 'guild' ? structuredClone(defaults) : {};
      }
      session.resetConfirmation = false;
      await interaction.update({
        components: session.setupPage !== undefined ? setupView(id, session) : editorView(id, session),
        allowedMentions: emptyMentions,
      });
      return;
    }
    if (action === 'save') {
      if (session.choosingSetup) throw new UserError('保存済み設定のプレビューから「この設定で設置」を選んでください。');
      if (session.setupPage !== undefined && session.setupPage !== 2) throw new UserError('最後の確認ページへ進んでから設置してください。');
      await interaction.deferUpdate();
      await this.saveEditor(interaction, id, session);
      return;
    }
    if (action === 'cancel') {
      this.editors.delete(id);
      await interaction.update({ components: [card('設定をキャンセルしました', '公開中の設定は変更されていません。')] });
      return;
    }
    if (session.setupPage !== undefined && ['setupnext', 'setupprev'].includes(action)) {
      session.setupPage = Math.max(0, Math.min(2, session.setupPage + (action === 'setupnext' ? 1 : -1))) as 0 | 1 | 2;
      await interaction.update({ components: setupView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (action === 'advanced') session.setupPage = undefined;
    if (action === 'features' && session.setupPage !== undefined && interaction.isStringSelectMenu()) {
      const urls = interaction.values.includes('urls');
      editSection(session, 'content', { text: interaction.values.includes('text'), images: interaction.values.includes('images'), urls });
      editSection(session, 'panel', { description: defaultPanelDescription(editorConfig(session).content) });
      await interaction.update({ components: setupView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (action === 'content' && interaction.isStringSelectMenu()) {
      const automaticDescription = isDefaultPanelDescription(editorConfig(session).panel.description);
      editSection(session, 'content', {
        text: interaction.values.includes('text'),
        images: interaction.values.includes('images'),
        urls: interaction.values.includes('urls'),
        caption: !interaction.values.includes('noCaption'),
      });
      if (automaticDescription) editSection(session, 'panel', { description: defaultPanelDescription(editorConfig(session).content) });
    } else if (action === 'safety' && interaction.isStringSelectMenu())
      editSection(session, 'content', { allowNsfw: interaction.values.includes('nsfw'), allowNsfl: interaction.values.includes('nsfl') });
    else if (action === 'providers' && interaction.isStringSelectMenu())
      editSection(session, 'content', { providers: interaction.values as Config['content']['providers'] });
    else if (action === 'roles' && interaction.isRoleSelectMenu()) editSection(session, 'moderation', { managerRoles: interaction.values });
    else if (action === 'directposts') editSection(session, 'moderation', { allowDirectPosts: !allowsDirectPosts(editorConfig(session)) });
    else if (action === 'allowedroles' && interaction.isRoleSelectMenu()) editSection(session, 'policy', { allowedRoles: interaction.values });
    else if ((action === 'reportchannel' || action === 'logchannel') && interaction.isChannelSelectMenu())
      editSection(session, 'moderation', { [action === 'reportchannel' ? 'reportChannel' : 'logChannel']: interaction.values[0] ?? null });
    else if (action === 'export') {
      await interaction.reply({
        content: 'この下書きの設定です。Webhookなどの秘密情報は含まれません。',
        flags: MessageFlags.Ephemeral,
        files: [new AttachmentBuilder(Buffer.from(exportTemplate(session.value)), { name: 'anonymous.json' })],
      });
      return;
    } else if (
      ![
        'back',
        'management',
        'toolsview',
        'panelpreview',
        'other',
        'restrictionview',
        'channelrestriction',
        'buttons',
        'safetyview',
        'limits',
        'providersview',
        'advanced',
      ].includes(action)
    ) {
      await interaction.showModal(editorModal(id, action, editorConfig(session)));
      return;
    }
    if (action === 'channelrestriction')
      editSection(session, 'moderation', { allowChannelRestriction: !editorConfig(session).moderation.allowChannelRestriction });
    if (action === 'channelrestriction' || action === 'restrictionview') {
      await interaction.update({ components: channelRestrictionView(id, session), allowedMentions: emptyMentions });
      return;
    }
    if (session.setupPage !== undefined) {
      await interaction.update({ components: setupView(id, session), allowedMentions: emptyMentions });
      return;
    }
    const management = ['management', 'roles', 'allowedroles', 'reportchannel', 'logchannel', 'directposts'].includes(action);
    await interaction.update({
      components:
        action === 'other'
          ? otherView(id, session)
          : ['safety', 'safetyview'].includes(action)
            ? safetyView(id, session)
            : action === 'buttons'
              ? buttonSettingsView(id, session)
              : management
                ? managementView(id, session)
                : editorView(id, session),
      allowedMentions: emptyMentions,
    });
  }
  async saveEditor(interaction: UIInteraction, id: string, session: EditorSession): Promise<void> {
    if (session.resumeConfirmation) throw new UserError('先に匿名投稿の再開を確認してください。');
    if (session.scope === 'channel' && !session.installing && !(await this.store.settings(session.guildId, session.channelId, true)).enabled)
      throw new UserError('匿名投稿は停止中です。案内の編集画面を開き直し、再開を確認してください。');
    const channel = await this.channel(session.guildId, session.channelId);
    const me = await channel.guild.members.fetchMe();
    const required = [
      PermissionFlagsBits.ViewChannel,
      channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.AttachFiles,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.ManageWebhooks,
    ];
    if (!allowsDirectPosts(editorConfig(session))) required.push(PermissionFlagsBits.ManageMessages);
    if (!channel.permissionsFor(me)?.has(required))
      throw new UserError(
        'Botに「チャンネルを見る・送信（スレッド内ではスレッドで送信）・履歴を見る・ファイル添付・埋め込みリンク・Webhook管理」を付与してください。',
      );
    const config = editorConfig(session);
    for (const [purpose, target] of [
      ['通報先', config.moderation.reportChannel],
      ['処置ログ先', config.moderation.logChannel],
    ] as const) {
      if (!target) continue;
      const destination = await this.channel(session.guildId, target, purpose);
      const permissions = destination.permissionsFor(me);
      const required = [
        ['チャンネルを見る', PermissionFlagsBits.ViewChannel],
        [
          destination.isThread() ? 'スレッドでメッセージを送信' : 'メッセージを送信',
          destination.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
        ],
      ] as const;
      const missing = required.filter(([, permission]) => !permissions?.has(permission)).map(([name]) => name);
      if (missing.length) throw new UserError(`${purpose}（<#${target}>）でBotに「${missing.join('・')}」を許可してください。`);
    }
    const affected = session.scope === 'guild' ? await this.store.configuredChannels(session.guildId) : [session.channelId];
    const actor = config.policy.retentionDays === 0 ? this.secrets.fingerprint('settings-actor', session.guildId, interaction.user.id) : interaction.user.id;
    await this.store.saveSettings(session.original, session.scope, session.value, actor, channel.name);
    const failed: string[] = [];
    for (const channelId of affected) {
      try {
        const destination = await this.channel(session.guildId, channelId);
        const settings = await this.store.settings(session.guildId, channelId, true);
        if (!settings.enabled && !session.installing) continue;
        const webhook = await this.posting.createWebhook(destination);
        const sent = await destination.send({ ...panelPayload(settings.config), flags: MessageFlags.IsComponentsV2 | MessageFlags.SuppressNotifications });
        const panelId = sent.id;
        if ((await this.store.setPanel(session.guildId, channelId, panelId, webhook, settings)) === false) {
          await destination.messages.delete(panelId).catch(() => undefined);
          throw new UserError('設定または受付状態が変更されたため、案内の更新を取り消しました。');
        }
        if (settings.panelId) await destination.messages.delete(settings.panelId).catch(() => undefined);
      } catch {
        failed.push(channelId);
      }
    }
    if (config.moderation.allowChannelRestriction !== session.original.config.moderation.allowChannelRestriction)
      await this.reports
        .refreshReportNotices(session.guildId, session.scope === 'channel' ? session.channelId : undefined)
        .catch(() => console.error('設定変更後の通報案内更新に失敗しました。'));
    this.editors.delete(id);
    await this.respond(interaction, [
      card(
        failed.length ? '設定は保存しました' : '設定を反映しました',
        failed.length
          ? `案内の更新に失敗したチャンネル: ${failed.map((channelId) => `<#${channelId}>`).join(' ')}\n権限を確認し、/setup または /settings から再反映してください。`
          : `${session.scope === 'guild' ? `サーバー標準を保存し、${affected.length}チャンネルの案内を更新しました。` : `<#${session.channelId}> の設定を保存しました。`}\n案内は投稿のたびに末尾へ再送されます。`,
        failed.length ? colors.warning : colors.success,
      ),
    ]);
  }
}
