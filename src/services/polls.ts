import { randomUUID } from 'node:crypto';
import { type Client, type ContainerBuilder, DiscordAPIError, MessageFlags, PermissionFlagsBits, type RepliableInteraction } from 'discord.js';
import { allowsDirectPosts } from '../domain/config.js';
import { UserError } from '../domain/errors.js';
import { isBotAdmin } from '../domain/permissions.js';
import { validateText } from '../domain/validation.js';
import type { Store } from '../infra/store.js';
import { card, colors, payload } from '../ui/components.js';
import { parsePollDuration, parseVoteText, pollData, pollEndResultView, pollOptionMark, pollView, pollVotedView } from '../ui/poll.js';

type Respond = (interaction: RepliableInteraction, components: ContainerBuilder[]) => Promise<void>;

export class Polls {
  constructor(
    private readonly client: Client,
    private readonly store: Store,
    private readonly respond: Respond,
  ) {}

  // 投票の作成先: テキスト・アナウンス・スレッドに加え、VC・ステージのテキストチャットも許可する
  private async pollChannel(guildId: string, channelId: string): Promise<import('discord.js').GuildTextBasedChannel> {
    const channel = await this.client.channels.fetch(channelId).catch((error) => {
      if (error instanceof DiscordAPIError && [10003, 50001, 50013].includes(Number(error.code)))
        throw new UserError(`投票の作成先（<#${channelId}>）を取得できません。チャンネルの存在とBotの閲覧権限を確認してください。`);
      throw error;
    });
    if (!channel || channel.isDMBased() || !channel.guild || channel.guild.id !== guildId || !('messages' in channel))
      throw new UserError(
        '投票の作成先（<#' +
          channelId +
          '>）には、このサーバーでBotがメッセージを送れるチャンネル (テキスト・アナウンス・スレッド・VC・ステージ) を指定してください。',
      );
    return channel as import('discord.js').GuildTextBasedChannel;
  }

  // /vote と !vote の両方から使う投票作成のコア
  // sendを指定するとその手段で投票カードを投稿する (/voteは元応答にして標準の「/voteを使用」表示を付ける)
  private async publishPoll(
    guildId: string,
    channelId: string,
    actorId: string,
    input: { question: string; options: string[]; showResults: boolean; multiple: boolean; endsAt: Date | null },
    send?: (components: Parameters<typeof payload>[0]) => Promise<{ id: string; delete: () => Promise<unknown> }>,
  ): Promise<{ id: string; messageId: string }> {
    // 投票は匿名投稿の設定に依存せず、実行者が送信できるチャンネルならどこでも作れる
    const settings = await this.store.settings(guildId, channelId, true);
    const question = input.question.trim();
    const options = input.options.map((value) => value.trim()).filter((value) => value.length > 0);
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
    if (botPermissions && !botPermissions.has(PermissionFlagsBits.SendMessages) && !botPermissions.has(PermissionFlagsBits.SendMessagesInThreads))
      throw new UserError('このBotにこのチャンネルへの送信権限がありません。サーバー管理者に確認してください。');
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
        id,
        guildId,
        channelId,
        messageId: message.id,
        creatorKey: actorId, // 作成者はHMAC化せずユーザーIDのまま保存する (終了操作の確認用)
        question,
        options,
        showResults: input.showResults,
        multiple: input.multiple,
        endsAt: input.endsAt,
      });
    } catch (error) {
      await message.delete().catch(() => undefined);
      throw error;
    }
    return { id, messageId: message.id };
  }

  async vote(interaction: import('discord.js').ChatInputCommandInteraction): Promise<void> {
    // 投票カードは元応答として投稿し、開始者はDiscord標準の「実行者が/voteを使用」表示で示す。
    // 元応答は公開になるため、完了通知とエラーは本人にだけ見えるフォローアップで伝える (!voteと同じ扱い)
    try {
      const guildId = interaction.guildId!,
        channelId = interaction.channelId!;
      // 実行者がそのチャンネルに送信できることを確認する (匿名投稿の設定有無は問わない)
      const target = await this.pollChannel(guildId, channelId);
      const userPermissions = target.permissionsFor?.(interaction.user.id);
      if (userPermissions && !userPermissions.has(PermissionFlagsBits.SendMessages))
        throw new UserError('このチャンネルにメッセージを送信する権限がありません。');
      // interactionに付与されるBotの実権限で判定 (非公開スレッドなどBotが閲覧できない場所では作成できない)
      const appPermissions = interaction.appPermissions;
      if (
        appPermissions &&
        (!appPermissions.has(PermissionFlagsBits.ViewChannel) ||
          !(appPermissions.has(PermissionFlagsBits.SendMessages) || appPermissions.has(PermissionFlagsBits.SendMessagesInThreads)))
      )
        throw new UserError('このBotにこのチャンネルの閲覧・送信権限がありません。非公開スレッドではBotをスレッドに追加してから実行してください。');
      const question = interaction.options.getString('question', true).trim();
      const options = [1, 2, 3, 4, 5].map((n) => interaction.options.getString(`option${n}`)?.trim() ?? '').filter((value) => value.length > 0);
      const show = interaction.options.getString('show', true);
      const showResults = show !== 'off';
      const multiple = interaction.options.getString('multiple') === 'on';
      const duration = interaction.options.getString('duration')?.trim();
      const endsAt = duration ? parsePollDuration(duration) : null;
      const created = await this.publishPoll(guildId, channelId, interaction.user.id, { question, options, showResults, multiple, endsAt }, (components) =>
        interaction.editReply(payload(components, false)),
      );
      const notice = card(
        '投票を作成しました',
        `投票した人の名前は記録されません。開始者は「あなたが/voteを使用」として表示されます。\n[投票を開く](https://discord.com/channels/${guildId}/${channelId}/${created.messageId})\n-# あなただけが「投票を終了」で終了できます。${endsAt ? `自動終了: <t:${Math.floor(endsAt.getTime() / 1000)}:f>` : '自動終了の設定はありません。'}\n-# 合計投票数はリアルタイム表示。個別の票数は${showResults ? '投票中から表示します' : '終了後に表示します'}。${multiple ? '\n-# 複数選択: 1人が複数の選択肢に投票できます。同じ選択肢をもう一度押すとその票だけ外れます。' : ''}`,
        colors.success,
      );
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
        const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
        const managed =
          isBotAdmin(message.author.id) ||
          member?.permissions.has(PermissionFlagsBits.ManageGuild) ||
          member?.roles.cache.some((role) => settings.config.moderation.managerRoles.includes(role.id));
        if (!managed) return;
      }
      if (content === '!vote')
        throw new UserError(
          '使い方: `!vote 投票名 q1:選択肢1 q2:選択肢2`\n`r:` は票数表示、`m:` は複数選択許可 (いずれもtrue/false、省略でoff)、`d:` は自動終了時間 (例: 30m、12h、3d)。',
        );
      const cooldownKey = `${message.guildId}:${message.author.id}`;
      const now = Date.now();
      for (const [key, at] of this.voteCooldowns) if (at <= now - 10_000) this.voteCooldowns.delete(key);
      if ((this.voteCooldowns.get(cooldownKey) ?? 0) > now - 10_000) throw new UserError('投票の作成は少し間隔をあけてください。');
      this.voteCooldowns.set(cooldownKey, now);
      const parsed = parseVoteText(content.slice('!vote'.length));
      const created = await this.publishPoll(message.guildId, message.channelId, message.author.id, parsed);
      // コマンドメッセージを削除できれば作成者も匿名のままになる。権限がなければ返信で知らせる
      const deleted = await message.delete().then(
        () => true,
        () => false,
      );
      if (!deleted)
        await message.reply(
          payload(
            [
              card(
                '投票を作成しました',
                `[投票を開く](https://discord.com/channels/${message.guildId}/${message.channelId}/${created.messageId})\n-# このコマンドのメッセージを削除する権限がないため残っています。`,
                colors.success,
              ),
            ],
            false,
          ),
        );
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
      if (poll.ended_at || !(await this.store.endPoll(id))) {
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
      await this.respond(interaction, [
        card(
          removed ? '投票を取り消しました' : '投票していませんでした',
          removed ? '選択肢の「投票する」で投票できます。' : 'この投票での投票記録はありません。',
          removed ? colors.success : colors.info,
        ),
      ]);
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
      await this.respond(interaction, [
        card(
          '投票済みです',
          'この選択肢にはすでに投票しています。\n-# 票を変えるときは別の選択肢の「投票する」、取り消すときは「投票を取り消す」を押してください。',
          colors.info,
        ),
      ]);
      return;
    }
    this.schedulePollRefresh(id);
    if (result === 'removed') {
      // 複数選択のトグル: その選択肢の票だけ外れた
      await this.respond(interaction, [
        card(
          '票を外しました',
          `${pollOptionMark(index)} ${poll.options[index]}
-# 他の選択肢の「投票する」で再度投票できます。`,
          colors.success,
        ),
      ]);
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
    if (!channel) {
      console.error('投票メッセージの再描画先を取得できませんでした', { poll: id });
      return;
    }
    await channel.messages
      .edit(poll.message_id, payload([pollView(pollData(poll), tally, id)], false))
      .catch((error) => console.error('投票メッセージの更新に失敗しました', { poll: id, error: error instanceof Error ? error.message : error }));
  }
  // 投票終了のお知らせ: 元の投票への返信で開始者メンションの一文を流し、続けて最も票の入った選択肢をV2で投稿する
  private async announcePollEnd(id: string): Promise<void> {
    const poll = await this.store.poll(id);
    if (!poll) return;
    const tally = await this.store.pollTally(id, poll.options.length);
    const channel = await this.pollChannel(poll.guild_id, poll.channel_id).catch(() => null);
    if (!channel) {
      console.error('投票終了のお知らせの投稿先を取得できませんでした', { poll: id });
      return;
    }
    const creator = /^\d{15,21}$/.test(poll.creator_key) ? poll.creator_key : undefined;
    try {
      await channel.send({
        content: `${creator ? `<@${creator}>の` : ''}投票「${poll.question}」が終了しました。`,
        reply: { messageReference: poll.message_id },
        allowedMentions: { parse: [] },
      }); // メンションは表示のみで通知しない
      const result = pollEndResultView(pollData(poll), tally, `https://discord.com/channels/${poll.guild_id}/${poll.channel_id}/${poll.message_id}`);
      if (result) await channel.send(payload([result], false));
    } catch (error) {
      console.error('投票終了のお知らせを投稿できませんでした', { poll: id, error: error instanceof Error ? error.message : error });
    }
  }
  // 起動時に既存の投票を最新の表示へ再描画する (コード更新後も表示を揃える)
  async auditPolls(): Promise<number> {
    const polls = await this.store.allPolls();
    for (const poll of polls) {
      try {
        await this.pollRefresh(poll.id);
      } catch {
        console.error('起動時の投票再描画に失敗しました', { poll: poll.id });
      }
    }
    return polls.length;
  }

  async endExpiredPolls(): Promise<void> {
    for (const poll of await this.store.expiredPolls()) {
      try {
        if (!(await this.store.endPoll(poll.id))) continue;
        await this.pollRefresh(poll.id);
        await this.announcePollEnd(poll.id);
      } catch {
        console.error('期限切れ投票の終了処理に失敗しました', { poll: poll.id });
      }
    }
  }
}
