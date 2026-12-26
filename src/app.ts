import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, GuildMember, DiscordAPIError,
  MessageFlags, ModalBuilder, PermissionFlagsBits, StringSelectMenuBuilder, ComponentType,
  type Client, type Interaction, type RepliableInteraction, type ModalSubmitInteraction,
} from 'discord.js';
import { ZodError } from 'zod';
import { isBotAdmin } from './domain/permissions.js';
import { isPostingChannel, type PostingChannel } from './domain/channels.js';
import { randomUUID } from 'node:crypto';
import { parsePollDuration, parseVoteText, pollData, pollHelp, pollEndResultView, pollOptionMark, pollView, pollVotedView } from './ui/poll.js';
import type { PollRow } from './infra/store.js';
import { defaults, defaultPanelDescription, isDefaultPanelDescription, exportTemplate, importTemplate, resolveConfig, parseRetention, allowsDirectPosts, type Config, type Overrides } from './domain/config.js';
import { UserError, MediaSafetyError, BlockedWordError, FloodControlError, errorMessage } from './domain/errors.js';
import { maskBlockedWords } from './domain/blocked-words.js';
import { mediaBytes, validateText, type PostInput } from './domain/validation.js';
import type { Store, ReportNotice } from './infra/store.js';
import type { SecretBox } from './infra/secrets.js';
import type { MediaService } from './media/service.js';
import { Posting } from './services/posting.js';
import { Panels } from './services/panels.js';
import { button, card, colors, help, panelPayload, payload, row, text } from './ui/components.js';
import { editSection, editorConfig, editorModal, editorView, setupView, reuseSetupView, backupsView, resetConfirmationView, resumeConfirmationView, otherView, channelRestrictionView, managementView, buttonSettingsView, safetyView, type EditorSession } from './ui/editor.js';
import { input, postModal } from './ui/modals.js';
import { previewView, type PreviewSession } from './ui/post.js';
import { Sessions } from './ui/sessions.js';
import {reportView} from './ui/report.js';
import {Moderation,punishmentLabels,type Punishment} from './services/moderation.js';
import { diagnosticCode, diagnosticDetails, minimalDiagnosticDetails, parseDiagnosticCode } from './infra/diagnostics.js';
import { bugReportUrl, reportOperation } from './ui/bug-report.js';
import { blockedTextView, type TextAction, type TextRecoverySession } from './ui/text-recovery.js';

const emptyMentions = { parse: [] as ('users' | 'roles' | 'everyone')[] };
const freshSetup = ():Overrides => ({
  panel:structuredClone(defaults.panel),content:{...defaults.content,urls:false,allowNsfw:false,allowNsfl:false},
  identity:{...defaults.identity},policy:{rules:defaults.policy.rules},moderation:{allowDirectPosts:false},
});
type UIInteraction = RepliableInteraction;

export class App {
  private retryingReports = false;
  readonly posting: Posting;
  readonly panels: Panels;
  readonly moderation:Moderation;
  readonly editors = new Sessions<EditorSession>();
  readonly previews = new Sessions<PreviewSession>();
  readonly textRecoveries = new Sessions<TextRecoverySession>();
  constructor(readonly client: Client, readonly store: Store, readonly secrets: SecretBox, readonly media: MediaService) {
    this.posting = new Posting(store, secrets, async (guildId, channelId) => {
      const channel = await this.channel(guildId, channelId);
      return channel.isThread() ? channel.id : undefined;
    });
    this.panels = new Panels(client,store);
    this.moderation=new Moderation(store,this.posting);
  }
  roles(interaction: UIInteraction): string[] {
    return interaction.member instanceof GuildMember ? [...interaction.member.roles.cache.keys()] : interaction.member?.roles ?? [];
  }
  setupSourceRoles(interaction: UIInteraction): string[] | undefined {
    return isBotAdmin(interaction.user.id)||interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)?undefined:this.roles(interaction);
  }
  async setupSources(interaction: UIInteraction, offset=0) {
    const sources=await this.store.savedSetups(interaction.guildId!,interaction.channelId!,offset,this.setupSourceRoles(interaction));
    return sources.map(source=>{
      const channel=this.client.channels?.cache.get(source.channelId);
      return {...source,name:channel&&'name' in channel&&typeof channel.name==='string'?channel.name:source.name};
    });
  }
  async requireManager(interaction: UIInteraction, channelId = interaction.channelId!): Promise<void> {
    if (isBotAdmin(interaction.user.id)) return;
    const settings = await this.store.settings(interaction.guildId!, channelId, true);
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) || this.roles(interaction).some(role => settings.config.moderation.managerRoles.includes(role))) return;
    throw new UserError('サーバー管理権限、または設定された管理ロールが必要です。');
  }
  async backupSource(interaction: UIInteraction, session: EditorSession, id: string) {
    const backup = session.backups?.slice(0,25).find(item => item.id === id);
    if (!backup) throw new UserError('一覧にあるバックアップを選択してください。');
    if (backup.channelId === null) {
      if (!isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('サーバー標準のバックアップにはサーバー管理権限が必要です。');
    } else await this.requireManager(interaction,backup.channelId);
    return backup;
  }
  async channel(guildId: string, channelId: string, purpose = '操作先'): Promise<PostingChannel> {
    const channel = await this.client.channels.fetch(channelId).catch(error => {
      if (error instanceof DiscordAPIError && [10003,50001,50013].includes(Number(error.code)))
        throw new UserError(`${purpose}（<#${channelId}>）を取得できません。チャンネルの存在とBotの閲覧権限を確認してください。`);
      throw error;
    });
    if (!isPostingChannel(channel) || channel.guild.id !== guildId)
      throw new UserError(`${purpose}（<#${channelId}>）には、このサーバーのテキスト・アナウンスチャンネルかスレッド（フォーラム内の投稿を含む）を指定してください。`);
    if (channel.isThread() && !channel.parent && channel.parentId) await this.client.channels.fetch(channel.parentId);
    return channel;
  }
  // 投票の作成先: テキスト・アナウンス・スレッドに加え、VC・ステージのテキストチャットも許可する
  private async pollChannel(guildId: string, channelId: string): Promise<import('discord.js').GuildTextBasedChannel> {
    const channel = await this.client.channels.fetch(channelId).catch(error => {
      if (error instanceof DiscordAPIError && [10003, 50001, 50013].includes(Number(error.code)))
        throw new UserError('投票の作成先（<#' + channelId + '>）を取得できません。チャンネルの存在とBotの閲覧権限を確認してください。');
      throw error;
    });
    if (!channel || channel.isDMBased() || !channel.guild || channel.guild.id !== guildId || !('messages' in channel))
      throw new UserError('投票の作成先（<#' + channelId + '>）には、このサーバーでBotがメッセージを送れるチャンネル (テキスト・アナウンス・スレッド・VC・ステージ) を指定してください。');
    return channel as import('discord.js').GuildTextBasedChannel;
  }

  // /vote と !vote の両方から使う投票作成のコア
  // sendを指定するとその手段で投票カードを投稿する (/voteは元応答にして標準の「/voteを使用」表示を付ける)
  private async publishPoll(guildId: string, channelId: string, actorId: string, input: { question: string; options: string[]; showResults: boolean; multiple: boolean; endsAt: Date | null }, send?: (components: Parameters<typeof payload>[0]) => Promise<{ id: string; delete: () => Promise<unknown> }>): Promise<{ id: string; messageId: string }> {
    // 投票は匿名投稿の設定に依存せず、実行者が送信できるチャンネルならどこでも作れる
    const settings = await this.store.settings(guildId, channelId, true);
    const question = input.question.trim();
    const options = input.options.map(value => value.trim()).filter(value => value.length > 0);
    if (!question) throw new UserError('投票名を入力してください。');
    if (options.length < 2) throw new UserError('お題を2つ以上入力してください。');
    if (new Set(options).size !== options.length) throw new UserError('お題が重複しています。');
    validateText(question, settings.config, 100);
    for (const option of options) validateText(option, settings.config, 40);
    const id = randomUUID();
    const poll = { question, options, showResults: input.showResults, multiple: input.multiple, endsAt: input.endsAt?.getTime() ?? null, ended: false };
    const channel = await this.pollChannel(guildId, channelId);
    const botPermissions = this.client.user ? channel.permissionsFor?.(this.client.user.id) : null;
    // スレッドではSendMessagesInThreadsがあれば送信できる (フォーラム内の投稿は親でSendMessagesが無効なことが多い)
    if (botPermissions && !botPermissions.has(PermissionFlagsBits.SendMessages) && !botPermissions.has(PermissionFlagsBits.SendMessagesInThreads)) throw new UserError('このBotにこのチャンネルへの送信権限がありません。サーバー管理者に確認してください。');
    const components = [pollView(poll, { counts: options.map(() => 0), voters: 0, votes: 0 }, id)];
    let message: { id: string; delete: () => Promise<unknown> };
    try {
      message = send ? await send(components) : await channel.send(payload(components, false));
    } catch (error) {
      // 非公開スレッドなどBotが閲覧できない場所では送信だけ失敗する (interactionは権限なく届く) ので分かりやすく伝える
      if (error instanceof DiscordAPIError && [50001, 50013].includes(Number(error.code)))
        throw new UserError('このBotにこのチャンネルの閲覧・送信権限がありません。非公開スレッドではBotをスレッドに追加してから実行してください。');
      throw error;
    }
    try {
      await this.store.createPoll({
        id, guildId, channelId, messageId: message.id,
        creatorKey: actorId, // 作成者はHMAC化せずユーザーIDのまま保存する (終了操作の確認用)
        question, options, showResults: input.showResults, multiple: input.multiple, endsAt: input.endsAt,
      });
    } catch (error) { await message.delete().catch(() => undefined); throw error; }
    return { id, messageId: message.id };
  }

  async vote(interaction: import('discord.js').ChatInputCommandInteraction): Promise<void> {
    // 投票カードは元応答として投稿し、開始者はDiscord標準の「実行者が/voteを使用」表示で示す。
    // 元応答は公開になるため、完了通知とエラーは本人にだけ見えるフォローアップで伝える (!voteと同じ扱い)
    try {
      const guildId = interaction.guildId!, channelId = interaction.channelId!;
      // 実行者がそのチャンネルに送信できることを確認する (匿名投稿の設定有無は問わない)
      const target = await this.pollChannel(guildId, channelId);
      const userPermissions = target.permissionsFor?.(interaction.user.id);
      if (userPermissions && !userPermissions.has(PermissionFlagsBits.SendMessages)) throw new UserError('このチャンネルにメッセージを送信する権限がありません。');
      // interactionに付与されるBotの実権限で判定 (非公開スレッドなどBotが閲覧できない場所では作成できない)
      const appPermissions = interaction.appPermissions;
      if (appPermissions && (!appPermissions.has(PermissionFlagsBits.ViewChannel) || !(appPermissions.has(PermissionFlagsBits.SendMessages) || appPermissions.has(PermissionFlagsBits.SendMessagesInThreads))))
        throw new UserError('このBotにこのチャンネルの閲覧・送信権限がありません。非公開スレッドではBotをスレッドに追加してから実行してください。');
      const question = interaction.options.getString('question', true).trim();
      const options = [1, 2, 3, 4, 5]
        .map(n => interaction.options.getString(`option${n}`)?.trim() ?? '')
        .filter(value => value.length > 0);
      const show = interaction.options.getString('show', true);
      const showResults = show !== 'off';
      const multiple = interaction.options.getString('multiple') === 'on';
      const duration = interaction.options.getString('duration')?.trim();
      const endsAt = duration ? parsePollDuration(duration) : null;
      const created = await this.publishPoll(guildId, channelId, interaction.user.id, { question, options, showResults, multiple, endsAt }, components => interaction.editReply(payload(components, false)));
      const notice = card('投票を作成しました', `投票した人の名前は記録されません。開始者は「あなたが/voteを使用」として表示されます。\n[投票を開く](https://discord.com/channels/${guildId}/${channelId}/${created.messageId})\n-# あなただけが「投票を終了」で終了できます。${endsAt ? `自動終了: <t:${Math.floor(endsAt.getTime() / 1000)}:f>` : '自動終了の設定はありません。'}\n-# 合計投票数はリアルタイム表示。個別の票数は${showResults ? '投票中から表示します' : '終了後に表示します'}。${multiple ? '\n-# 複数選択: 1人が複数の選択肢に投票できます。同じ選択肢をもう一度押すとその票だけ外れます。' : ''}`, colors.success);
      await interaction.followUp(payload([notice]));
    } catch (error) {
      const detail = error instanceof UserError ? error.message : '投票を作成できませんでした。';
      if (!(error instanceof UserError)) console.error('/voteの処理に失敗しました', error);
      const failure = card('投票を作成できません', detail, colors.warning);
      // 未応答のときにfollowUpすると初期応答扱いでephemeralが無視され全員に見えるので、その場合はreplyで出す
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload([failure])).catch(() => undefined);
      else await interaction.reply(payload([failure])).catch(() => undefined);
    }
  }

  // !vote テキストコマンド (例: !vote あなたは...？ q1:社会人 q2:学生 r:false d:3d)
  private voteCooldowns = new Map<string, number>();
  async voteMessage(message: import('discord.js').Message): Promise<void> {
    if (!message.inGuild() || message.author.bot || message.webhookId) return;
    const content = message.content.trim();
    if (content !== '!vote' && !content.startsWith('!vote ')) return;
    try {
      // 匿名チャンネル (通常投稿を削除する設定) では通常投稿として処理されるため何もしない
      const settings = await this.store.settings(message.guildId, message.channelId);
      if (settings.enabled && !allowsDirectPosts(settings.config)) {
        const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
        const managed = isBotAdmin(message.author.id) || member?.permissions.has(PermissionFlagsBits.ManageGuild)
          || member?.roles.cache.some(role => settings.config.moderation.managerRoles.includes(role.id));
        if (!managed) return;
      }
      if (content === '!vote') throw new UserError('使い方: `!vote 投票名 q1:選択肢1 q2:選択肢2`\n`r:` は票数表示、`m:` は複数選択許可 (いずれもtrue/false、省略でoff)、`d:` は自動終了時間 (例: 30m、12h、3d)。');
      const cooldownKey = `${message.guildId}:${message.author.id}`;
      const now = Date.now();
      for (const [key, at] of this.voteCooldowns) if (at <= now - 10_000) this.voteCooldowns.delete(key);
      if ((this.voteCooldowns.get(cooldownKey) ?? 0) > now - 10_000) throw new UserError('投票の作成は少し間隔をあけてください。');
      this.voteCooldowns.set(cooldownKey, now);
      const parsed = parseVoteText(content.slice('!vote'.length));
      const created = await this.publishPoll(message.guildId, message.channelId, message.author.id, parsed);
      // コマンドメッセージを削除できれば作成者も匿名のままになる。権限がなければ返信で知らせる
      const deleted = await message.delete().then(() => true, () => false);
      if (!deleted) await message.reply(payload([card('投票を作成しました', `[投票を開く](https://discord.com/channels/${message.guildId}/${message.channelId}/${created.messageId})\n-# このコマンドのメッセージを削除する権限がないため残っています。`, colors.success)], false));
    } catch (error) {
      const detail = error instanceof UserError ? error.message : '投票を作成できませんでした。';
      if (!(error instanceof UserError)) console.error('!voteの処理に失敗しました', error);
      await message.reply(payload([card('投票を作成できません', detail, colors.warning)], false)).catch(() => undefined);
    }
  }

  async pollAction(interaction: import('discord.js').ButtonInteraction, id: string): Promise<void> {
    // 集計の再編集を含むため3秒窓を超えやすい。先にackしてから処理する
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const poll = await this.store.poll(id);
    if (!poll || poll.guild_id !== interaction.guildId) throw new UserError('この投票は存在しないか、保存期限を過ぎています。');
    const userKey = this.store.identityKey(`${poll.guild_id}:poll`, interaction.user.id);
    const kind = interaction.customId.split(':')[0];
    if (kind === 'pollend') {
      // 作成者はユーザーIDで判定。旧投票はHMAC化されたキーで保存されているため両方を受け入れる
      if (poll.creator_key !== interaction.user.id && poll.creator_key !== userKey) throw new UserError('投票を開始した人だけが終了できます。');
      if (poll.ended_at || !await this.store.endPoll(id)) {
        // 終了済みでも表示が進行中のまま残っている場合はここで直す
        await this.pollRefresh(id);
        await this.respond(interaction, [card('終了済み', 'この投票はすでに終了しています。', colors.info)]);
        return;
      }
      await this.pollRefresh(id); // 開票は即時・確実に流す
      this.schedulePollRefresh(id); // 保険: 直前の編集がレート待ちで滞留しても最終状態を再送する
      await this.announcePollEnd(id); // 終了のお知らせを元の投票への返信として流す
      await this.respond(interaction, [card('投票を終了しました', '結果は投票メッセージに表示されています。', colors.success)]);
      return;
    }
    if (poll.ended_at) {
      // 終了済みなら表示を結果に切り替えてから案内する (自動終了直後の取り残し対策)
      this.schedulePollRefresh(id);
      await this.respond(interaction, [card('この投票は終了しています', '結果は投票メッセージに表示されています。', colors.info)]);
      return;
    }
    if (poll.ends_at && poll.ends_at.getTime() <= Date.now()) {
      // 期限は過ぎたが終了処理がまだ (再起動直後・掃除前) → この場で確定させて結果を描く
      await this.store.endPoll(id);
      await this.pollRefresh(id);
      this.schedulePollRefresh(id); // 保険: 直前の編集がレート待ちで滞留しても最終状態を再送する
      await this.announcePollEnd(id);
      await this.respond(interaction, [card('この投票は終了しています', '自動終了時刻を過ぎたため結果を表示しました。', colors.info)]);
      return;
    }
    if (kind === 'pollcancel') {
      const removed = await this.store.cancelPollVote(id, userKey);
      if (removed) this.schedulePollRefresh(id); // 再描画は殺到時にも1回にまとめる
      // 取り消す票がなければそのまま案内 (終了済み・期限切れは上で弾いている)
      await this.respond(interaction, [card(removed ? '投票を取り消しました' : '投票していませんでした', removed ? '選択肢の「投票する」で投票できます。' : 'この投票での投票記録はありません。', removed ? colors.success : colors.info)]);
      return;
    }
    const index = Number(interaction.customId.split(':')[2]);
    if (!Number.isInteger(index) || index < 0 || index >= poll.options.length) throw new UserError('選択肢を確認してください。');
    const result = await this.store.castPollVote(id, userKey, index, poll.multiple);
    if (result === 'rejected') {
      // チェックと書き込みの間に終了したレアケース。表示も結果に寄せておく
      this.schedulePollRefresh(id);
      throw new UserError('この投票は終了しています。');
    }
    if (result === 'same') {
      // 同じ選択肢の押し直しは変更ではなく確認として扱う
      await this.respond(interaction, [card('投票済みです', 'この選択肢にはすでに投票しています。\n-# 票を変えるときは別の選択肢の「投票する」、取り消すときは「投票を取り消す」を押してください。', colors.info)]);
      return;
    }
    this.schedulePollRefresh(id);
    if (result === 'removed') {
      // 複数選択のトグル: その選択肢の票だけ外れた
      await this.respond(interaction, [card('票を外しました', `${pollOptionMark(index)} ${poll.options[index]}
-# 他の選択肢の「投票する」で再度投票できます。`, colors.success)]);
      return;
    }
    await this.respond(interaction, [pollVotedView(pollData(poll), [index], result === 'changed')]);
  }
  // 投票メッセージの編集を間引く: 先頭は即時、以降はinterval間隔で1回にまとめる (Discordの編集レート約5回/5秒に対し最大約1回/1.5秒)
  private pollRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pollRefreshLast = new Map<string, number>();
  private pollRefreshDelay = 2500;
  private pollRefreshInterval = 1500;
  private schedulePollRefresh(id: string, delay = this.pollRefreshDelay): void {
    if (this.pollRefreshTimers.has(id)) return; // すでに予約済みなら最後の1回にまとめる
    const last = this.pollRefreshLast.get(id) ?? 0;
    const wait = Math.max(delay, last + this.pollRefreshInterval - Date.now());
    const timer = setTimeout(() => {
      this.pollRefreshTimers.delete(id);
      void this.pollRefresh(id);
    }, wait);
    timer.unref();
    this.pollRefreshTimers.set(id, timer);
  }

  async pollRefresh(id: string): Promise<void> {
    const poll = await this.store.poll(id);
    if (!poll) return;
    this.pollRefreshLast.set(id, Date.now()); // 直接編集も間引きの対象にする
    const tally = await this.store.pollTally(id, poll.options.length);
    const channel = await this.pollChannel(poll.guild_id, poll.channel_id).catch(() => null);
    if (!channel) { console.error('投票メッセージの再描画先を取得できませんでした', { poll: id }); return; }
    await channel.messages.edit(poll.message_id, payload([pollView(pollData(poll), tally, id)], false))
      .catch(error => console.error('投票メッセージの更新に失敗しました', { poll: id, error: error instanceof Error ? error.message : error }));
  }
  // 投票終了のお知らせ: 元の投票への返信で開始者メンションの一文を流し、続けて最も票の入った選択肢をV2で投稿する
  private async announcePollEnd(id: string): Promise<void> {
    const poll = await this.store.poll(id);
    if (!poll) return;
    const tally = await this.store.pollTally(id, poll.options.length);
    const channel = await this.pollChannel(poll.guild_id, poll.channel_id).catch(() => null);
    if (!channel) { console.error('投票終了のお知らせの投稿先を取得できませんでした', { poll: id }); return; }
    const creator = /^\d{15,21}$/.test(poll.creator_key) ? poll.creator_key : undefined;
    try {
      await channel.send({ content: `${creator ? `<@${creator}>の` : ''}投票「${poll.question}」が終了しました。`,
        reply: { messageReference: poll.message_id }, allowedMentions: { parse: [] } }); // メンションは表示のみで通知しない
      const result = pollEndResultView(pollData(poll), tally, `https://discord.com/channels/${poll.guild_id}/${poll.channel_id}/${poll.message_id}`);
      if (result) await channel.send(payload([result], false));
    } catch (error) {
      console.error('投票終了のお知らせを投稿できませんでした', { poll: id, error: error instanceof Error ? error.message : error });
    }
  }
  async endExpiredPolls(): Promise<void> {
    for (const poll of await this.store.expiredPolls()) {
      try {
        if (!await this.store.endPoll(poll.id)) continue;
        await this.pollRefresh(poll.id);
        await this.announcePollEnd(poll.id);
      } catch { console.error('期限切れ投票の終了処理に失敗しました', { poll: poll.id }); }
    }
  }
  async respond(interaction: UIInteraction, components: ContainerBuilder[]): Promise<void> {
    if (interaction.deferred || interaction.replied) await interaction.editReply({ components, flags: MessageFlags.IsComponentsV2, allowedMentions: emptyMentions });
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
      if (error instanceof ZodError) message = error.issues.map(issue => issue.message).slice(0, 3).join('\n');
      if (!(error instanceof UserError) && !(error instanceof ZodError)) {
        title = '処理エラー';
        let code = diagnosticCode();
        let privateMode = true;
        try { privateMode = (await this.store.settings(interaction.guildId!, interaction.channelId!, true)).config.policy.retentionDays === 0; } catch {}
        const details = privateMode ? minimalDiagnosticDetails(error) : diagnosticDetails(error);
        const action = privateMode ? reportOperation(interaction) : interaction.isCommand() ? interaction.commandName : 'customId' in interaction ? interaction.customId.split(':').filter((_, index) => index !== 1).join(':').slice(0, 100) : '不明';
        const guildId = privateMode && interaction.guildId ? this.secrets.fingerprint('diagnostic-guild', interaction.guildId) : interaction.guildId;
        const channelId = privateMode && interaction.channelId ? this.secrets.fingerprint('diagnostic-channel', interaction.channelId) : interaction.channelId;
        const interactionId = privateMode ? this.secrets.fingerprint('diagnostic-operation', interaction.id) : interaction.id;
        try {
          for (let attempt = 0; ; attempt++) {
            try { await this.store.saveDiagnostic(code, guildId, channelId, interactionId, action, details, privateMode); break; }
            catch (saveError) {
              if (attempt >= 4 || !(saveError instanceof Error) || (saveError as Error & { code?: string }).code !== '23505') throw saveError;
              code = diagnosticCode();
            }
          }
        }
        catch { console.error('エラー詳細のDB保存に失敗しました', { code }); }
        console.error('操作を処理できませんでした', { code, action, interactionId, details });
        reportCode = code;
        message += `\n\nエラーID: \`${code}\``;
      }
      const view = card(title, message, colors.danger);
      if (!(error instanceof MediaSafetyError) && !(error instanceof FloodControlError) && !(error instanceof ZodError)) {
        view.addActionRowComponents(row(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('バグを報告')
          .setURL(bugReportUrl(reportOperation(interaction), reportCode, occurredAt))));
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
        if (!isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('エラー詳細の確認にはサーバー管理権限が必要です。');
        const code = parseDiagnosticCode(interaction.options.getString('code', true));
        if (!code) throw new UserError('表示されたエラーIDを指定してください。');
        const record = (await this.store.diagnostic(code, interaction.guildId!))
          ?? (await this.store.diagnostic(code, this.secrets.fingerprint('diagnostic-guild', interaction.guildId!)));
        if (!record) throw new UserError('このサーバーの保存期間内のエラーが見つかりません。');
        await this.respond(interaction, [card(`エラー詳細: ${code}`, `操作: ${record.action}\n発生時刻: ${record.created_at.toISOString()}\n\n${record.details.slice(0, 3000).replaceAll('`', 'ˋ')}`, colors.warning)]); return;
      }
      case 'setup':
      case 'settings': {
        await this.requireManager(interaction);
        const setup = interaction.commandName === 'setup';
        const scope = setup ? 'channel' : interaction.options.getString('scope') === 'guild' ? 'guild' : 'channel';
        if (scope === 'guild' && !isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('サーバー標準の変更にはサーバー管理権限が必要です。');
        const value = setup ? freshSetup() : scope === 'guild' ? settings.base : settings.overrides;
        const session: EditorSession = { owner: interaction.user.id, guildId: interaction.guildId!, channelId: interaction.channelId!, original: settings, scope, value: structuredClone(value), installing: setup, setupPage: setup ? 0 : undefined,
          setupAvatar: setup ? this.client.user?.displayAvatarURL({ size: 128 }) : undefined };
        if (setup) {
          session.setupSources = await this.setupSources(interaction);
          session.choosingSetup = session.setupSources.length>0;
          if(session.setupSources.some(source=>source.channelId===session.channelId)){session.reuseSource=session.channelId;session.value=structuredClone(settings.config);}
        }
        session.resumeConfirmation = !setup && scope === 'channel' && !settings.enabled;
        const id = this.editors.create(session);
        await this.respond(interaction, session.resumeConfirmation ? resumeConfirmationView(id) : session.choosingSetup ? reuseSetupView(id,session) : setup ? setupView(id, session) : editorView(id, session)); return;
      }
      case 'help': await this.respond(interaction, [help(settings.config)]); return;
      case 'stop': {
        await this.requireManager(interaction);
        await this.store.disable(interaction.guildId!, interaction.channelId!);
        const channel = await this.channel(interaction.guildId!, interaction.channelId!);
        const stopped = await this.store.settings(interaction.guildId!,interaction.channelId!,true);
        if (stopped.panelId) await channel.messages.edit(stopped.panelId, { content:null,embeds:[], components: [card('匿名投稿は停止中です', '管理者が受付を再開するまで投稿できません。', colors.warning)], flags: MessageFlags.IsComponentsV2 }).catch(() => undefined);
        await this.respond(interaction, [card('受付を停止しました', '過去の投稿の本人操作は引き続き利用できます。再開は /setup または案内の編集から行えます。', colors.success)]); return;
      }
      case 'vote': await this.vote(interaction); return;
      case 'mine': await this.mine(interaction); return;
      case 'reports': {
        await this.requireManager(interaction);
        const reports = await this.store.openReports(interaction.guildId!, interaction.channelId!);
        const view = card('未対応の通報', reports.length ? '確認する通報を選んでください。投稿者の実名は表示しません。' : '未対応の通報はありません。', reports.length ? colors.warning : colors.info);
        if (reports.length) view.addActionRowComponents(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
          .setCustomId('reports:select').setPlaceholder('通報を選ぶ').addOptions(reports.map(report => ({ label: `${report.count}件 · ${report.content.slice(0, 60) || '画像投稿'}`, description: report.reason.trim().slice(0, 80) || '理由の記載なし', value: report.message_id })))));
        await this.respond(interaction, [view]); return;
      }
      case 'post': {
        await this.send(interaction, interaction.options.getString('text', true), []); return;
      }
      case 'image': {
        if (!settings.enabled || !settings.config.content.images) throw new UserError('このチャンネルでは画像投稿を利用できません。');
        const attachment = interaction.options.getAttachment('file') ?? interaction.options.getAttachment('attachment');
        if (!attachment) throw new UserError('投稿するファイルを添付してください。');
        await this.posting.preflight({ guildId: interaction.guildId!, channelId: interaction.channelId!, userId: interaction.user.id, operationId: interaction.id,
          text: interaction.options.getString('text') ?? interaction.options.getString('content') ?? '' }, settings.config);
        const files = await this.media.attachments([attachment.url], settings.config, interaction.guildId!);
        await this.send(interaction, interaction.options.getString('text') ?? interaction.options.getString('content') ?? '', files); return;
      }
      case 'panel': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
        if (!settings.enabled || !settings.webhook) throw new UserError('このチャンネルには匿名投稿が設置されていません。/setup から設置してください。');
        await this.panels.restore(interaction.guildId!, interaction.channelId!);
        const after = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
        if (after.panelId && after.panelId !== settings.panelId) await this.respond(interaction, [card('案内を再送しました', '案内はチャンネルの最下部にあります。', colors.success)]);
        else if (after.panelId) await this.respond(interaction, [card('案内はあります', '案内は最後に送った位置にあります。新しい投稿のたびに最下部へ移動します。', colors.info)]);
        else await this.respond(interaction, [card('案内を確認できませんでした', '手元で /setup から再設置してください。', colors.warning)]);
        return;
      }
      case 'url': {
        await this.prepareUrl(interaction, interaction.options.getString('link', true), interaction.options.getString('text') ?? ''); return;
      }
    }
  }
  async auditPanels(filter?: (guildId: string) => boolean): Promise<void> {
    for (const { guildId, channelId } of await this.store.configuredPanels()) {
      if (filter && !filter(guildId)) continue;
      await this.panels.restore(guildId, channelId).catch(() => console.error(`起動時の案内確認に失敗しました(チャンネル:${channelId})`));
    }
  }
  // 起動時に既存の投票を最新の表示へ再描画する (コード更新後も表示を揃える)
  async auditPolls(): Promise<number> {
    const polls = await this.store.allPolls();
    for (const poll of polls) {
      try { await this.pollRefresh(poll.id); }
      catch { console.error('起動時の投票再描画に失敗しました', { poll: poll.id }); }
    }
    return polls.length;
  }
  async refreshReportNotices(guildId?:string,channelId?:string):Promise<void>{
    for await(const notice of this.store.openReportNotices(guildId,channelId)){
      try{
        const settings=await this.store.settings(notice.guild_id,notice.channel_id,true);
        if(!settings.config.moderation.reportChannel)continue;
        const detail=await this.store.reportDetail(notice.guild_id,notice.channel_id,notice.message_id);if(!detail)continue;
        const destination=await this.channel(notice.guild_id,settings.config.moderation.reportChannel);
        await destination.messages.edit(notice.notification_id,{content:null,embeds:[],components:[reportView(detail,!!settings.config.moderation.allowChannelRestriction)],flags:MessageFlags.IsComponentsV2,allowedMentions:emptyMentions});
      }catch{console.error('保存済みの通報案内を更新できませんでした。');}
    }
  }
  async send(interaction: UIInteraction, content: string, media: PostInput['media'], source?: string, replyTo?: string, videoLinks?: string[]): Promise<void> {
    await this.withBlockedText(interaction, content, { kind: 'post', media, source, replyTo, videoLinks }, async () => {
      const link = await this.posting.publish({ operationId: interaction.id, guildId: interaction.guildId!, channelId: interaction.channelId!,
        userId: interaction.user.id, roles: this.roles(interaction), text: content, media, source, replyTo, videoLinks });
      let notice = '';
      try { await this.panels.bump(interaction.guildId!, interaction.channelId!); }
      catch { notice = '\n案内の再送に失敗しました。投稿は送信済みです。管理者に案内の権限を確認してもらってください。'; }
      if (notice) await this.respond(interaction, [card('案内を確認してください', `[投稿を開く](${link})${notice}`, colors.warning)]);
      else await interaction.deleteReply().catch(() => console.error('投稿済みの操作画面を閉じられませんでした。'));
    });
  }
  async prepareUrl(interaction: UIInteraction, url: string, content: string, replyTo?: string): Promise<void> {
    await this.withBlockedText(interaction, content, { kind: 'url', url, replyTo }, async () => {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (!settings.enabled) throw new UserError('このチャンネルには匿名投稿が設置されていません。');
      validateText(url, settings.config, 1800, 'source'); validateText(content, settings.config);
      if (!settings.config.content.caption && content.trim()) throw new UserError('このチャンネルでは画像に説明文を付けられません。');
      await this.posting.preflight({ guildId: interaction.guildId!, channelId: interaction.channelId!, userId: interaction.user.id, operationId: interaction.id, text: content }, settings.config);
      const result = await this.media.fromUrl(url, settings.config, interaction.guildId!);
      const session: PreviewSession = { owner: interaction.user.id, guildId: interaction.guildId!, channelId: interaction.channelId!,
        files: result.files, source: result.source, text: content, warnings: result.warnings, selected: result.files.map((_, index) => index), sending: false, videoLinks: result.videoLinks, replyTo };
      const id = this.previews.create(session, result.files.reduce((sum, file) => sum + mediaBytes(file), 0));
      await interaction.editReply({ ...payload(previewView(id, session, settings.config.content.caption)), flags: MessageFlags.IsComponentsV2,
        files: session.files.map(file => new AttachmentBuilder(file.data, { name: file.name })) });
    });
  }
  async withBlockedText(interaction: UIInteraction, content: string, action: TextAction, operation: () => Promise<void>): Promise<void> {
    try { await operation(); }
    catch (error) {
      if (!(error instanceof BlockedWordError) || error.scope !== 'body') throw error;
      const bytes = Buffer.byteLength(content) + (action.kind === 'post' ? action.media.reduce((sum,file)=>sum+mediaBytes(file),0) : 0);
      let id: string;
      try {
        id = this.textRecoveries.create({ owner: interaction.user.id, guildId: interaction.guildId!, channelId: interaction.channelId!,
          text: content, action, maxLength: error.maxLength, busy: false }, bytes);
      } catch { throw new UserError(`${error.message}\n\nやり直し用の本文を一時保存できませんでした。本文をコピーして投稿し直してください。`); }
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
      validateText(content, settings.config); session.text = content;
      if (restoring) await interaction.editReply({ ...payload(previewView(previewId, session, true)), flags: MessageFlags.IsComponentsV2,
        attachments: [], files: session.files.map(file => new AttachmentBuilder(file.data, { name: file.name })) });
      else if (interaction.isModalSubmit() && interaction.isFromMessage()) await interaction.update({ components: previewView(previewId, session, true), allowedMentions: emptyMentions });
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
  async component(interaction: import('discord.js').ButtonInteraction | import('discord.js').AnySelectMenuInteraction | import('discord.js').MenuActionItemInteraction): Promise<void> {
    const [prefix, id, action] = interaction.customId.split(':');
    if (prefix === 'pollhelp' && interaction.isButton()) {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      // 投票チャンネル固有のルール設定がなければ、匿名つぶやきパネルのチャンネル設定を引き継ぐ
      let config = settings.config;
      if (!settings.overrides.policy?.rules) {
        const panel = (await this.store.configuredPanels())
          .filter(p => p.guildId === interaction.guildId)
          .sort((a, b) => a.channelId.localeCompare(b.channelId, undefined, { numeric: true }))[0];
        if (panel && panel.channelId !== interaction.channelId) {
          config = (await this.store.settings(interaction.guildId!, panel.channelId, true)).config;
        }
      }
      await this.respond(interaction, [pollHelp(config)]);
      return;
    }
    if ((prefix === 'pollvote' || prefix === 'pollcancel' || prefix === 'pollend') && id && interaction.isButton()) {
      await this.pollAction(interaction, id);
      return;
    }
    if (prefix === 'blocked' && id && interaction.isButton()) {
      const session = this.recovery(interaction, id);
      if (action === 'edit') {
        await interaction.showModal(new ModalBuilder().setCustomId(`blocked:${id}:submit`).setTitle('文字を編集')
          .addLabelComponents(input('text', '本文', session.text, session.maxLength, true, false)));
      } else if (action === 'mask') {
        session.busy = true;
        try {
          await interaction.deferUpdate();
          const settings = await this.store.settings(session.guildId, session.channelId, true);
          await this.retryText(interaction, id, session, maskBlockedWords(session.text, settings.config.policy.blockedWords));
        } finally { session.busy = false; }
      }
      return;
    }
    if (prefix === 'post') {
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (id === 'help') { await this.respond(interaction, [help(settings.config)]); return; }
      if (!settings.enabled) throw new UserError('このチャンネルの匿名投稿は現在停止しています。');
      if (id !== 'text' && id !== 'image' && id !== 'url') return;
      if (!settings.config.content[id === 'image' ? 'images' : id === 'url' ? 'urls' : 'text']) throw new UserError('この投稿方法は現在無効です。');
      await interaction.showModal(postModal(id, settings.config)); return;
    }
    if (prefix === 'cfg' && id && action) { await this.configure(interaction, id, action); return; }
    if (prefix === 'preview' && id && action) {
      const session = this.previews.get(id, interaction.user.id, interaction.guildId!);
      if (session.sending) throw new UserError('この投稿は送信処理中です。');
      if (action === 'select' && interaction.isStringSelectMenu()) {
        session.selected = interaction.values.map(Number).filter(index => Number.isInteger(index) && index >= 0 && index < session.files.length);
        const settings = await this.store.settings(session.guildId, session.channelId,true);
        await interaction.update({ components: previewView(id, session, settings.config.content.caption), allowedMentions: emptyMentions }); return;
      }
      if (action === 'cancel') {
        this.previews.delete(id); await interaction.update({ components: [card('投稿をキャンセルしました', '画像は公開されていません。')], attachments: [] }); return;
      }
      if (action === 'edit') {
        const settings = await this.store.settings(session.guildId, session.channelId);
        if (!settings.config.content.caption) throw new UserError('このチャンネルでは説明文を付けられません。');
        await interaction.showModal(new ModalBuilder().setCustomId(`caption:${id}`).setTitle('説明文を変更').addLabelComponents(input('text', '説明文（任意）', session.text, 1800, true, false))); return;
      }
      if (action === 'send') {
        session.sending = true;
        await interaction.deferUpdate();
        try { await this.send(interaction, session.text, session.selected.map(index => session.files[index]!), session.source, session.replyTo, session.videoLinks); this.previews.delete(id); }
        catch (error) { session.sending = false; throw error; }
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
        await this.respond(interaction, [confirm]); return;
      }
      if (action === 'confirm') { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); await this.posting.remove(interaction.guildId!, interaction.channelId!, id, interaction.user.id); await this.respond(interaction, [card('削除しました', '投稿は公開チャンネルから削除されました。', colors.success)]); return; }
      if (action === 'edit') {
        const settings=await this.store.settings(interaction.guildId!,interaction.channelId!,true);
        if(post.media.length&&!settings.config.content.caption)throw new UserError('このチャンネルでは画像に説明文を付けられません。');
        await interaction.showModal(new ModalBuilder().setCustomId(`selfedit:${id}`).setTitle('自分の投稿を編集').addLabelComponents(input('text', '本文', post.content, post.layout === 'legacy' ? 2000 : 1800, true, false))); return;
      }
      if (action === 'cancel') { await this.respond(interaction, [card('キャンセルしました', '投稿は変更されていません。')]); return; }
    }
    if (prefix === 'mine' && interaction.isStringSelectMenu()) {
      const message = interaction.values[0]!;
      const post = await this.posting.own(interaction.guildId!, interaction.channelId!, message, interaction.user.id);
      const result = card('自分の投稿', `${post.content.slice(0, 1000) || '画像投稿'}\n[投稿を開く](https://discord.com/channels/${interaction.guildId}/${interaction.channelId}/${message})`);
      const settings=await this.store.settings(interaction.guildId!,interaction.channelId!,true);
      result.addActionRowComponents(row(...(post.media.length&&!settings.config.content.caption?[]:[button(`own:${message}:edit`, '編集')]), button(`own:${message}:delete`, '削除', ButtonStyle.Danger)));
      await interaction.update({ components: [result], allowedMentions: emptyMentions }); return;
    }
    if (prefix === 'reports' && interaction.isStringSelectMenu()) {
      await this.requireManager(interaction);
      const report = (await this.store.openReports(interaction.guildId!, interaction.channelId!)).find(item => item.message_id === interaction.values[0]);
      if (!report) throw new UserError('この通報は対応済みか保存期限を過ぎています。');
      const detail=await this.store.reportDetail(interaction.guildId!,interaction.channelId!,report.message_id);
      if(!detail)throw new UserError('この通報は対応済みか保存期限を過ぎています。');
      const settings=await this.store.settings(interaction.guildId!,interaction.channelId!,true);
      const view=reportView(detail,!!settings.config.moderation.allowChannelRestriction);
      await interaction.update({ components: [view], allowedMentions: emptyMentions }); return;
    }
    if(prefix==='punish'&&id&&action){
      const channelId=interaction.customId.split(':')[3]!;await this.requireManager(interaction,channelId);
      if(!Object.hasOwn(punishmentLabels,action))throw new UserError('処罰操作を確認してください。');
      await interaction.showModal(new ModalBuilder().setCustomId(`punishconfirm:${id}:${action}:${channelId}`).setTitle(`${punishmentLabels[action as Punishment]}を実行しますか？`).addLabelComponents(input('reason','理由（任意・確定すると実行します）','',500,true,false)));return;
    }
    if ((prefix === 'mod' || prefix === 'moderate') && id && action) {
      const targetChannel = interaction.customId.split(':')[3]!;
      await this.requireManager(interaction, targetChannel);
      if (prefix === 'mod' && action !== 'resolve') {
        const view = card(action === 'delete' ? '投稿を削除しますか？' : '匿名機能を利用停止にしますか？', action === 'delete' ? '公開投稿を削除します。通報された証拠は保存期限まで保持します。' : 'このサーバーの匿名投稿を24時間利用停止にします。サーバーのBANやタイムアウトは実行しません。', colors.warning);
        view.addActionRowComponents(row(button(`moderate:${id}:${action}:${targetChannel}`, '実行する', ButtonStyle.Danger), button(`dismiss:confirm`, 'キャンセル')));
        await this.respond(interaction, [view]); return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (action === 'delete') { await this.posting.remove(interaction.guildId!, targetChannel, id); await this.store.resolveReport(interaction.guildId!, id, interaction.user.id); }
      else if (action === 'restrict') await this.store.restrict(interaction.guildId!, id, interaction.user.id, 24);
      else if (action === 'resolve') await this.store.resolveReport(interaction.guildId!, id, interaction.user.id);
      else return;
      await this.respond(interaction, [card('対応を記録しました', action === 'restrict' ? 'このサーバーの匿名機能を24時間利用停止にしました。' : action === 'delete' ? '投稿を削除しました。' : '通報を対応済みにしました。', colors.success)]);
      const settings = await this.store.settings(interaction.guildId!, targetChannel);
      if (settings.config.moderation.logChannel) {
        const channel = await this.channel(interaction.guildId!, settings.config.moderation.logChannel);
        await channel.send(payload([card('匿名投稿の対応', `操作: ${action}\n担当: <@${interaction.user.id}>\n投稿ID: ${id}`)], false));
      }
    }
    if (prefix === 'dismiss') { await this.respond(interaction, [card('キャンセルしました', '処置は実行されていません。')]); return; }
  }
  async configure(interaction: import('discord.js').ButtonInteraction | import('discord.js').AnySelectMenuInteraction | import('discord.js').MenuActionItemInteraction, id: string, action: string): Promise<void> {
    if (action === 'tools' && interaction.isStringSelectMenu()) {
      const selected = interaction.values[0];
      if (!selected || !['management', 'filter', 'export', 'import'].includes(selected)) throw new UserError('設定する項目を選択してください。');
      action = selected;
    }
    const session = this.editors.get(id, interaction.user.id, interaction.guildId!);
    await this.requireManager(interaction, session.channelId);
    if (session.scope === 'guild' && !isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('サーバー標準の変更にはサーバー管理権限が必要です。');
    if (action === 'other') session.returnToOther = true;
    if (action === 'back') session.returnToOther = false;
    if (action === 'resumeconfirm') {
      if (!session.resumeConfirmation) throw new UserError('再開の確認画面から操作してください。');
      session.resumeConfirmation = false; session.installing = true; session.resuming = true;
      await interaction.update({components:editorView(id,session),allowedMentions:emptyMentions});return;
    }
    if (session.resumeConfirmation && action !== 'cancel') throw new UserError('先に匿名投稿の再開を確認してください。');
    if (!action.startsWith('restore')) {
      session.pendingRevision = undefined; session.selectedBackup = undefined; session.deletingBackup = false;
    }
    if (action.startsWith('restore')) {
      if (action === 'restorecancel') {
        session.pendingRevision = undefined; session.selectedBackup = undefined; session.deletingBackup = false;
        await interaction.update({components:session.choosingSetup ? reuseSetupView(id,session) : session.setupPage !== undefined ? setupView(id,session) : session.returnToOther ? otherView(id,session) : editorView(id,session),allowedMentions:emptyMentions}); return;
      }
      if (action === 'restoreapply') {
        if (!session.selectedBackup || !session.pendingRevision) throw new UserError('設定バックアップの確認画面から選択してください。');
        const backup = await this.backupSource(interaction,session,session.selectedBackup);
        const saved = await this.store.settingsBackup(session.guildId,backup.channelId,session.selectedBackup);
        if (!saved) throw new UserError('バックアップは削除済みか、保存期限切れです。一覧を開き直してください。');
        editorConfig({...session,value:saved}); session.value = saved;
        session.pendingRevision = undefined; session.selectedBackup = undefined; session.deletingBackup = false;
        session.choosingSetup = false;
        if (session.setupPage !== undefined || session.installing && !session.resuming) session.setupPage = 2;
        await interaction.update({components:session.setupPage !== undefined ? setupView(id,session) : session.returnToOther ? otherView(id,session) : editorView(id,session),allowedMentions:emptyMentions}); return;
      }
      if (action === 'restore') { session.backupCursors = []; session.selectedBackup = undefined; session.pendingRevision = undefined; session.deletingBackup = false; }
      else if (action === 'restoreprev' || action === 'restorenext') {
        session.backupCursors ??= [];
        if (action === 'restorenext') {
          if ((session.backups?.length ?? 0)<=25) throw new UserError('次のページはありません。');
          session.backupCursors.push(session.backups![24]!.id);
        } else session.backupCursors.pop();
        session.selectedBackup = undefined; session.pendingRevision = undefined; session.deletingBackup = false;
      }
      else if (action === 'restoreselect' && interaction.isStringSelectMenu()) {
        const selected = interaction.values[0];
        if (!selected) throw new UserError('一覧にあるバックアップを選択してください。');
        const backup = await this.backupSource(interaction,session,selected);
        const saved = await this.store.settingsBackup(session.guildId,backup.channelId,selected);
        if (!saved) throw new UserError('バックアップは削除済みか、保存期限切れです。一覧を開き直してください。');
        editorConfig({...session,value:saved}); session.selectedBackup = selected; session.pendingRevision = saved; session.deletingBackup = false;
      } else if (action === 'restoredelete' || action === 'restoredeleteconfirm' || action === 'restoredeletecancel') {
        if (!session.selectedBackup || !session.pendingRevision) throw new UserError('先に削除するバックアップを選択してください。');
        if (action === 'restoredeleteconfirm') {
          if (!session.deletingBackup) throw new UserError('バックアップの削除確認画面を開いてください。');
          const backup = await this.backupSource(interaction,session,session.selectedBackup);
          await this.store.deleteSettingsBackup(session.guildId,backup.channelId,session.selectedBackup);
          session.pendingRevision = undefined; session.selectedBackup = undefined; session.deletingBackup = false;
        } else session.deletingBackup = action === 'restoredelete';
      } else throw new UserError('設定バックアップの一覧を開き直してください。');
      session.backups = await this.store.settingsBackups(session.guildId,this.setupSourceRoles(interaction),session.backupCursors?.at(-1));
      await interaction.update({components:backupsView(id,session),allowedMentions:emptyMentions}); return;
    }
    if (['newsetup','reusesource','reuseapply','reuseedit','reuseprev','reusenext'].includes(action)) {
      if(!session.choosingSetup)throw new UserError('保存済み設定の選択画面を開き直してください。');
      if(action==='newsetup') {session.value=freshSetup();session.choosingSetup=false;session.reuseSource=undefined;session.setupPage=0;}
      else if(action==='reuseprev'||action==='reusenext') {
        const page=session.setupSourcePage??0;
        if(action==='reusenext'&&(session.setupSources?.length??0)<=25)throw new UserError('次の候補はありません。');
        session.setupSourcePage=Math.max(0,page+(action==='reusenext'?1:-1));
        session.setupSources=await this.setupSources(interaction,session.setupSourcePage*25);
      } else if(action==='reusesource'&&interaction.isStringSelectMenu()) {
        const source=interaction.values[0];
        if(!source||!session.setupSources?.slice(0,25).some(item=>item.channelId===source))throw new UserError('候補にある設定を選んでください。');
        await this.requireManager(interaction,source);
        const config=await this.store.savedSetup(session.guildId,source);
        if(!config)throw new UserError('保存済みの設定が見つかりません。/setupから開き直してください。');
        session.value=config;session.reuseSource=source;
      } else if(action==='reuseapply'||action==='reuseedit') {
        if(!session.reuseSource)throw new UserError('使いたい設定を選んでください。');
        await this.requireManager(interaction,session.reuseSource);
        if(action==='reuseapply'){await interaction.deferUpdate();await this.saveEditor(interaction,id,session);return;}
        session.choosingSetup=false;session.setupPage=2;
      }
      await interaction.update({components:session.choosingSetup?reuseSetupView(id,session):setupView(id,session),allowedMentions:emptyMentions});return;
    }
    if (!['reset', 'resetconfirm', 'resetcancel'].includes(action)) session.resetConfirmation = false;
    if (action === 'reset') {
      session.resetConfirmation = true;
      await interaction.update({ components: resetConfirmationView(id, session), allowedMentions: emptyMentions }); return;
    }
    if (action === 'resetconfirm' || action === 'resetcancel') {
      if (action === 'resetconfirm') {
        if (!session.resetConfirmation) throw new UserError('先に「標準に戻す」または「初期値に戻す」から確認画面を開いてください。');
        session.value = session.scope === 'guild' ? structuredClone(defaults) : {};
      }
      session.resetConfirmation = false;
      await interaction.update({ components: session.setupPage !== undefined ? setupView(id, session) : editorView(id, session), allowedMentions: emptyMentions }); return;
    }
    if (action === 'save') {
      if(session.choosingSetup)throw new UserError('保存済み設定のプレビューから「この設定で設置」を選んでください。');
      if (session.setupPage !== undefined && session.setupPage !== 2) throw new UserError('最後の確認ページへ進んでから設置してください。');
      await interaction.deferUpdate();
      await this.saveEditor(interaction, id, session); return;
    }
    if (action === 'cancel') { this.editors.delete(id); await interaction.update({ components: [card('設定をキャンセルしました', '公開中の設定は変更されていません。')] }); return; }
    if (session.setupPage !== undefined && ['setupnext', 'setupprev'].includes(action)) {
      session.setupPage = Math.max(0, Math.min(2, session.setupPage + (action === 'setupnext' ? 1 : -1))) as 0 | 1 | 2;
      await interaction.update({ components: setupView(id, session), allowedMentions: emptyMentions }); return;
    }
    if (action === 'advanced') session.setupPage = undefined;
    if (action === 'features' && session.setupPage !== undefined && interaction.isStringSelectMenu()) {
      const urls = interaction.values.includes('urls');
      editSection(session, 'content', { text: interaction.values.includes('text'), images: interaction.values.includes('images'), urls });
      editSection(session, 'panel', { description: defaultPanelDescription(editorConfig(session).content) });
      await interaction.update({ components: setupView(id, session), allowedMentions: emptyMentions }); return;
    }
    if (action === 'content' && interaction.isStringSelectMenu()) {
      const automaticDescription = isDefaultPanelDescription(editorConfig(session).panel.description);
      editSection(session, 'content', {
        text: interaction.values.includes('text'), images: interaction.values.includes('images'), urls: interaction.values.includes('urls'),
        caption: !interaction.values.includes('noCaption'),
      });
      if (automaticDescription) editSection(session, 'panel', { description: defaultPanelDescription(editorConfig(session).content) });
    }
    else if (action === 'safety' && interaction.isStringSelectMenu()) editSection(session, 'content', { allowNsfw: interaction.values.includes('nsfw'), allowNsfl: interaction.values.includes('nsfl') });
    else if (action === 'providers' && interaction.isStringSelectMenu()) editSection(session, 'content', { providers: interaction.values as Config['content']['providers'] });
    else if (action === 'roles' && interaction.isRoleSelectMenu()) editSection(session, 'moderation', { managerRoles: interaction.values });
    else if (action === 'directposts') editSection(session, 'moderation', { allowDirectPosts: !allowsDirectPosts(editorConfig(session)) });
    else if (action === 'allowedroles' && interaction.isRoleSelectMenu()) editSection(session, 'policy', { allowedRoles: interaction.values });
    else if ((action === 'reportchannel' || action === 'logchannel') && interaction.isChannelSelectMenu()) editSection(session, 'moderation', { [action === 'reportchannel' ? 'reportChannel' : 'logChannel']: interaction.values[0] ?? null });
    else if (action === 'export') {
      await interaction.reply({ content: 'この下書きの設定です。Webhookなどの秘密情報は含まれません。', flags: MessageFlags.Ephemeral,
        files: [new AttachmentBuilder(Buffer.from(exportTemplate(session.value)), { name: 'anonymous.json' })] }); return;
    } else if (!['back', 'management','toolsview','panelpreview','other','restrictionview','channelrestriction','buttons','safetyview','limits','providersview','advanced'].includes(action)) { await interaction.showModal(editorModal(id, action, editorConfig(session))); return; }
    if(action==='channelrestriction')editSection(session,'moderation',{allowChannelRestriction:!editorConfig(session).moderation.allowChannelRestriction});
    if(action==='channelrestriction'||action==='restrictionview'){await interaction.update({components:channelRestrictionView(id,session),allowedMentions:emptyMentions});return;}
    if (session.setupPage !== undefined) {
      await interaction.update({ components: setupView(id, session), allowedMentions: emptyMentions }); return;
    }
    const management = ['management', 'roles', 'allowedroles', 'reportchannel', 'logchannel', 'directposts'].includes(action);
    await interaction.update({ components: action === 'other' ? otherView(id,session) : ['safety','safetyview'].includes(action)?safetyView(id,session):action==='buttons'?buttonSettingsView(id,session):management ? managementView(id, session) : editorView(id, session), allowedMentions: emptyMentions });
  }
  async saveEditor(interaction: UIInteraction, id: string, session: EditorSession): Promise<void> {
    if (session.resumeConfirmation) throw new UserError('先に匿名投稿の再開を確認してください。');
    if (session.scope === 'channel' && !session.installing && !(await this.store.settings(session.guildId,session.channelId,true)).enabled) throw new UserError('匿名投稿は停止中です。案内の編集画面を開き直し、再開を確認してください。');
    const channel = await this.channel(session.guildId, session.channelId);
    const me = await channel.guild.members.fetchMe();
    const required = [PermissionFlagsBits.ViewChannel, channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageWebhooks];
    if (!allowsDirectPosts(editorConfig(session))) required.push(PermissionFlagsBits.ManageMessages);
    if (!channel.permissionsFor(me)?.has(required)) throw new UserError('Botに「チャンネルを見る・送信（スレッド内ではスレッドで送信）・履歴を見る・ファイル添付・埋め込みリンク・Webhook管理」を付与してください。');
    const config = editorConfig(session);
    for (const [purpose, target] of [['通報先', config.moderation.reportChannel], ['処置ログ先', config.moderation.logChannel]] as const) {
      if (!target) continue;
      const destination = await this.channel(session.guildId, target, purpose);
      const permissions = destination.permissionsFor(me);
      const required = [
        ['チャンネルを見る', PermissionFlagsBits.ViewChannel],
        [destination.isThread() ? 'スレッドでメッセージを送信' : 'メッセージを送信', destination.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages],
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
        const sent = await destination.send({ ...panelPayload(settings.config),flags:MessageFlags.IsComponentsV2 | MessageFlags.SuppressNotifications });
        const panelId = sent.id;
        if (await this.store.setPanel(session.guildId, channelId, panelId, webhook, settings) === false) {
          await destination.messages.delete(panelId).catch(() => undefined);
          throw new UserError('設定または受付状態が変更されたため、案内の更新を取り消しました。');
        }
        if (settings.panelId) await destination.messages.delete(settings.panelId).catch(() => undefined);
      } catch { failed.push(channelId); }
    }
    if(config.moderation.allowChannelRestriction!==session.original.config.moderation.allowChannelRestriction)await this.refreshReportNotices(session.guildId,session.scope==='channel'?session.channelId:undefined).catch(()=>console.error('設定変更後の通報案内更新に失敗しました。'));
    this.editors.delete(id);
    await this.respond(interaction, [card(failed.length ? '設定は保存しました' : '設定を反映しました', failed.length ?
      `案内の更新に失敗したチャンネル: ${failed.map(channelId => `<#${channelId}>`).join(' ')}\n権限を確認し、/setup または /settings から再反映してください。` :
      `${session.scope === 'guild' ? `サーバー標準を保存し、${affected.length}チャンネルの案内を更新しました。` : `<#${session.channelId}> の設定を保存しました。`}\n案内は投稿のたびに末尾へ再送されます。`, failed.length ? colors.warning : colors.success)]);
  }
  async modal(interaction: ModalSubmitInteraction): Promise<void> {
    const [prefix, id, action] = interaction.customId.split(':');
    const field = (name: string) => interaction.fields.getTextInputValue(name);
    const selected = (name:string) => interaction.fields.fields.get(name)?.type===ComponentType.StringSelect
      ? interaction.fields.getStringSelectValues(name)[0]??'' : field(name);
    if (prefix === 'blocked' && id && action === 'submit') {
      const session = this.recovery(interaction, id);
      session.busy = true;
      try { await interaction.deferUpdate(); await this.retryText(interaction, id, session, field('text')); }
      finally { session.busy = false; }
      return;
    }
    if (prefix === 'submit' || prefix === 'reply' || prefix === 'replyimage' || prefix === 'replyurl') {
      // 設定照会より先にackする(3秒窓対策)
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      const kind = prefix === 'reply' ? 'text' : prefix === 'replyimage' ? 'image' : prefix === 'replyurl' ? 'url' : id;
      const content = interaction.fields.fields.has('text') ? field('text') : '';
      if (kind === 'url') { await this.prepareUrl(interaction, field('url'), content, prefix === 'replyurl' ? id : undefined); return; }
      if (kind === 'image' && !settings.config.content.images) throw new UserError('このチャンネルではファイルの直接添付を利用できません。');
      await this.posting.preflight({ guildId: interaction.guildId!, channelId: interaction.channelId!, userId: interaction.user.id, operationId: interaction.id, text: content }, settings.config);
      const files = kind === 'image' ? await this.media.attachments([...interaction.fields.getUploadedFiles('files', true).values()].map(file => file.url), settings.config, interaction.guildId!) : [];
      await this.send(interaction, content, files, undefined, prefix === 'reply' || prefix === 'replyimage' ? id : undefined); return;
    }
    if (prefix === 'selfedit' && id) { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); await this.editPost(interaction, id, field('text')); return; }
    if (prefix === 'report' && id) { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); await this.report(interaction, id, field('reason')); return; }
    if(prefix==='punishconfirm'&&id&&action){
      const channelId=interaction.customId.split(':')[3]!;
      await interaction.deferReply({flags:MessageFlags.Ephemeral});
      await this.requireManager(interaction,channelId);
      const guild=await this.client.guilds.fetch(interaction.guildId!);
      const reason=field('reason').trim();
      const result=await this.moderation.execute(guild,channelId,id,interaction.user.id,action as Punishment,reason);
      const settings=await this.store.settings(interaction.guildId!,channelId,true);let warning=result.warning;
      if(result.report.notificationId&&settings.config.moderation.reportChannel){
        try{const destination=await this.channel(interaction.guildId!,settings.config.moderation.reportChannel);await destination.messages.edit(result.report.notificationId,{content:null,embeds:[],components:[reportView(result.report,!!settings.config.moderation.allowChannelRestriction,punishmentLabels[action as Punishment])],flags:MessageFlags.IsComponentsV2,allowedMentions:emptyMentions});}
        catch{warning+='\n対応は記録済みですが、通報通知の表示を更新できませんでした。';}
      }
      if(action!=='none'&&settings.config.moderation.logChannel){
        const punishment=action==='ban'?'サーバーBANを実施しました。':action==='timeout'?'一か月タイムアウトを実施しました。':'匿名投稿の利用をこのチャンネルで無期限停止しました。';
        const removal=action==='restrict'?'':result.warning?'\n(対象メッセージを自動削除できませんでした)':'\n(対象メッセージは自動削除されています)';
        const content=`**❌匿名つぶやき処罰通知❌**\n\n**対象番号：**匿名${String(result.report.anonymousId).padStart(3,'0')}\n**処罰理由：**${reason || '未記入'}\n${punishment}\n**元メッセージ：**[匿名つぶやき](https://discord.com/channels/${interaction.guildId}/${channelId}/${id})${removal}`;
        try{const destination=await this.channel(interaction.guildId!,settings.config.moderation.logChannel);await destination.send({content,allowedMentions:emptyMentions});}
        catch{warning+='\n処罰ログを送信できませんでした。';}
      }
      await this.respond(interaction,[card('対応を記録しました',`${punishmentLabels[action as Punishment]}で処理を終了しました。${warning?'\n'+warning:''}`,warning?colors.warning:colors.success)]);return;
    }
    if (prefix === 'caption' && id) {
      await this.updateCaption(interaction, id, field('text'));
      return;
    }
    if (prefix === 'edit' && id && action) {
      const session = this.editors.get(id, interaction.user.id, interaction.guildId!);
      await this.requireManager(interaction, session.channelId);
      if (session.scope === 'guild' && !isBotAdmin(interaction.user.id) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('サーバー標準の変更にはサーバー管理権限が必要です。');
      const copy = structuredClone(session);
      if (session.resumeConfirmation) throw new UserError('先に匿名投稿の再開を確認してください。');
      switch (action) {
        case 'restrictionrelease': {
          const userId=field('userId').trim();if(!/^[1-9]\d{16,19}$/.test(userId))throw new UserError('ユーザーのDiscord IDを指定してください。');
          await this.store.releaseChannelRestriction(session.guildId,session.channelId,userId,interaction.user.id);
          const view=channelRestrictionView(id,session,'利用停止を解除しました。');
          if(interaction.isFromMessage())await interaction.update({components:view,allowedMentions:emptyMentions});
          else await this.respond(interaction,view);return;
        }
        case 'display': {
          const repost = selected('repost').trim().toLowerCase();
          const urlAutoLabel=selected('urlAutoLabel').trim().toLowerCase();
          if ([repost,urlAutoLabel].some(value=>!['on','off'].includes(value))) throw new UserError('切り替え項目を選択してください。');
          editSection(copy, 'panel', { style:'v2', repost: repost === 'on',metadata:false,urlAutoLabel:urlAutoLabel==='on' }); break;
        }
        case 'caption': {
          const value=selected('caption');if(!['on','off'].includes(value))throw new UserError('説明文の許可を選択してください。');
          editSection(copy,'content',{caption:value==='on'});break;
        }
        case 'styles': {
          const changes=Object.fromEntries(['text','image','url','help'].map(kind=>[`${kind}Style`,selected(`${kind}Style`).trim().toLowerCase()]));
          editSection(copy,'panel',changes);break;
        }
        case 'emojis': {
          const changes=Object.fromEntries(['text','image','url','help'].map(kind=>[`${kind}Emoji`,field(`${kind}Emoji`).trim()]));
          editSection(copy,'panel',changes);break;
        }
        case 'appearance': {
          const current = editorConfig(copy).panel.color ?? null;
          const clear = interaction.fields.fields.has('clearColor') && selected('clearColor') === 'on';
          const picked = interaction.fields.getPickedColor('color');
          editSection(copy, 'panel', { title: field('title'), description: field('description'), color: clear ? null : picked ?? current, footer: field('footer') }); break;
        }
        case 'images': editSection(copy, 'panel', { image: field('image'), thumbnail: field('thumbnail') }); break;
        case 'labels': editSection(copy, 'panel', { textLabel: field('textLabel'), imageLabel: field('imageLabel'), urlLabel: field('urlLabel'), helpLabel: field('helpLabel'), ...(field('urlLabel')!==editorConfig(copy).panel.urlLabel?{urlAutoLabel:false}:{}) }); break;
        case 'rules': editSection(copy, 'policy', { rules: field('rules'), rulesUrl: field('rulesUrl') }); break;
        case 'urlcleanup': case 'references': {
          const name = action === 'urlcleanup' ? 'cleanUrls' : 'linkReferences';
          const value = selected(name);
          if (!['on','off'].includes(value)) throw new UserError('有効・無効を選択してください。');
          editSection(copy,'policy',{[name]:value === 'on'});break;
        }
        case 'limitsbasic': editSection(copy, 'policy', { cooldown: Number(field('cooldown')) }); editSection(copy, 'moderation', { reportThreshold: Number(field('threshold')) }); break;
        case 'spam': editSection(copy, 'policy', { postsPerMinute: Number(field('posts')), charsPerMinute: Number(field('chars60')),
          charsPerFiveMinutes: Number(field('chars300')), spamTimeoutMinutes: Number(field('timeout')), duplicateSeconds: Number(field('duplicate')) }); break;
        case 'identity': {
          if (!['on', 'off'].includes(selected('showId').toLowerCase())) throw new UserError('匿名IDの表示を選択してください。');
          editSection(copy, 'identity', { showId: selected('showId').toLowerCase() === 'on', minutes: Number(field('minutes')) });
          editSection(copy, 'policy', { retentionDays: parseRetention(field('retention')), reportRetentionDays: parseRetention(field('reportRetention')) }); break;
        }
        case 'filter': editSection(copy, 'policy', { blockedWords: field('words').split('\n').map(value => value.trim()).filter(Boolean), blockedDomains: field('domains').split('\n').map(value => value.trim().toLowerCase()).filter(Boolean) }); break;
        case 'import': {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const attachment = interaction.fields.getUploadedFiles('template', true).first();
          if (!attachment || attachment.size > 64 * 1024) throw new UserError('64KB以内の設定JSONを添付してください。');
          const result = await this.media.http.get(attachment.url, 64 * 1024);
          let imported: unknown; try { imported = JSON.parse(result.data.toString('utf8')); } catch { throw new UserError('JSONファイルの形式を確認してください。'); }
          const overrides = importTemplate(imported, session.original.base);
          copy.value = session.scope === 'guild' ? resolveConfig(session.original.base, overrides) : overrides;
          session.value = copy.value;
          await this.respond(interaction, editorView(id, session)); return;
        }
        default: return;
      }
      session.value = copy.value;
      if (interaction.isFromMessage()) await interaction.update({ components: session.returnToOther ? otherView(id,session) : editorView(id, session), allowedMentions: emptyMentions });
    }
  }
  async context(interaction: import('discord.js').MessageContextMenuCommandInteraction): Promise<void> {
    const id = interaction.targetId;
    if (interaction.commandName === '埋め込みを編集（Admin）') {
      await this.requireManager(interaction);
      const settings = await this.store.settings(interaction.guildId!, interaction.channelId!, true);
      if (settings.panelId !== id) throw new UserError('このBotが設置した匿名投稿の案内を選択してください。');
      const session: EditorSession = { owner: interaction.user.id, guildId: interaction.guildId!, channelId: interaction.channelId!,
        scope: 'channel', original: settings, value: structuredClone(settings.overrides), installing: false, resumeConfirmation: !settings.enabled };
      const key = this.editors.create(session);
      await this.respond(interaction, session.resumeConfirmation ? resumeConfirmationView(key) : editorView(key, session)); return;
    }
    const post = await this.store.post(interaction.guildId!, interaction.channelId!, id);
    if (!post) throw new UserError('このBotの保存期間内の匿名投稿を選択してください。');
    const settings = await this.store.settings(interaction.guildId!, interaction.channelId!);
    if (interaction.commandName === 'メッセージに返信') {
      const kind = settings.config.content.text ? 'text' : settings.config.content.images ? 'image' : settings.config.content.urls ? 'url' : null;
      if (!kind) throw new UserError('このチャンネルでは返信に使える投稿方法がありません。');
      const prefix = kind === 'text' ? 'reply' : kind === 'image' ? 'replyimage' : 'replyurl';
      await interaction.showModal(postModal(kind, settings.config, `${prefix}:${id}`)); return;
    }
    if (interaction.commandName === '匿名つぶやき通報') {
      if (!settings.config.moderation.reportChannel) throw new UserError('このサーバーの通報先がまだ設定されていません。管理者に連絡してください。');
      await interaction.showModal(new ModalBuilder().setCustomId(`report:${id}`).setTitle('投稿を通報').addLabelComponents(input('reason', '通報の理由（任意）', '', 1000, true, false))); return;
    }
    await this.posting.own(interaction.guildId!, interaction.channelId!, id, interaction.user.id);
    if (interaction.commandName === 'メッセージを編集') {
      const settings=await this.store.settings(interaction.guildId!,interaction.channelId!,true);
      if(post.media.length&&!settings.config.content.caption)throw new UserError('このチャンネルでは画像に説明文を付けられません。');
      await interaction.showModal(new ModalBuilder().setCustomId(`selfedit:${id}`).setTitle('自分の投稿を編集').addLabelComponents(input('text', '本文', post.content, post.layout === 'legacy' ? 2000 : 1800, true, false))); return;
    }
    const confirm = card('この投稿を削除しますか？', '削除後も、すでに通報された内容は保存期限まで保持されます。', colors.warning);
    confirm.addActionRowComponents(row(button(`own:${id}:confirm`, '削除する', ButtonStyle.Danger), button(`own:${id}:cancel`, 'キャンセル')));
    await this.respond(interaction, [confirm]);
  }
  async mine(interaction: UIInteraction): Promise<void> {
    const settings=await this.store.settings(interaction.guildId!,interaction.channelId!,true);
    if(settings.config.policy.retentionDays===0){
      await this.respond(interaction,[card('投稿履歴を保存していません','このチャンネルでは投稿ログを保存しないため、Botによる本人編集・削除・送信結果照合は利用できません。')]);return;
    }
    const posts = await this.store.ownPosts(interaction.guildId!, interaction.channelId!, interaction.user.id);
    const pending = await this.store.uncertainPosts(interaction.guildId!, interaction.channelId!, interaction.user.id);
    const result = card('自分の投稿', posts.length ? '操作する投稿を選んでください。この一覧はあなただけに表示されています。' : pending.length ? '送信結果の確認が必要な投稿があります。下の一覧から確認してください。' : '保存期間内の投稿はありません。');
    if (posts.length) result.addActionRowComponents(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId('mine:select').setPlaceholder('投稿を選ぶ').addOptions(posts.map(post => ({
        label: (post.content.replace(/\s+/g, ' ').slice(0, 65) || '画像投稿'),
        description: new Date(post.created_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }), value: post.message_id!,
      })))));
    const views = [result];
    if (pending.length) {
      const recovery = card('送信結果を確認', '通信が途切れた投稿です。再送せず、Discordに届いた投稿を確認します。投稿番号を受け取れなかった場合は自動確認できません。', colors.warning);
      recovery.addActionRowComponents(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
        .setCustomId('recover:select').setPlaceholder('確認する投稿を選ぶ').addOptions(pending.map(post => ({
          label: post.content.replace(/\s+/g, ' ').slice(0, 65) || '画像投稿',
          description: new Date(post.created_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }), value: post.operation_id,
        })))));
      views.push(recovery);
    }
    await this.respond(interaction, views);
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
        const detail=await this.store.reportDetail(interaction.guildId!,interaction.channelId!,messageId);
        if(detail?.notificationId){
          const destination=await this.channel(interaction.guildId!,settings.config.moderation.reportChannel);
          await destination.messages.edit(detail.notificationId,{content:null,embeds:[],components:[reportView(detail,!!settings.config.moderation.allowChannelRestriction)],flags:MessageFlags.IsComponentsV2,allowedMentions:emptyMentions});
        }
      } catch (error) {
        throw new UserError('通報は保存しました。管理者への通知に失敗したため、5分後に再試行します。');
      }
    }
    await this.respond(interaction, [card('通報を受け付けました', `通報者の名前は通報先の管理者に表示されます。${settings.config.moderation.reportThreshold}人の通報が集まると管理者へ通知します。`, colors.success)]);
  }
  async sendReportNotice(notice: ReportNotice): Promise<void> {
    const { guild_id: guildId, channel_id: channelId, message_id: messageId } = notice;
    const settings = await this.store.settings(guildId, channelId, true);
    if (!settings.config.moderation.reportChannel || notice.count < settings.config.moderation.reportThreshold) return;
    const token = await this.store.claimReportNotification(guildId, messageId);
    if (!token) return;
    try {
      const destination = await this.channel(guildId, settings.config.moderation.reportChannel);
      const detail=await this.store.reportDetail(guildId,channelId,messageId);
      const notification=reportView(detail??notice,!!settings.config.moderation.allowChannelRestriction);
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
    } finally { this.retryingReports = false; }
  }
}
