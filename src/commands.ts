import { ApplicationCommandType, ContextMenuCommandBuilder, SlashCommandBuilder } from 'discord.js';

const guildCommand = (name: string, description: string) => new SlashCommandBuilder().setName(name).setDescription(description).setDMPermission(false);
export const commands = [
  guildCommand('error', 'エラーIDから保存された詳細を確認する').addStringOption((option) =>
    option.setName('code').setDescription('8桁のエラーID（以前のERR-形式も利用可能）').setRequired(true).setMaxLength(20),
  ),
  guildCommand('setup', '使いたい機能を選んで、このチャンネルに匿名投稿を設置する'),
  guildCommand('settings', '案内・ルール・投稿方法をプレビューしながら設定する').addStringOption((option) =>
    option.setName('scope').setDescription('設定する範囲').addChoices({ name: 'このチャンネル', value: 'channel' }, { name: 'サーバー標準', value: 'guild' }),
  ),
  guildCommand('post', '匿名でメッセージを投稿する').addStringOption((option) =>
    option.setName('text').setDescription('本文').setRequired(true).setMaxLength(1800),
  ),
  guildCommand('image', '匿名で画像を投稿する')
    .addAttachmentOption((option) => option.setName('file').setDescription('画像').setRequired(true))
    .addStringOption((option) => option.setName('text').setDescription('説明文（任意）').setMaxLength(1800)),
  guildCommand('url', '公開URLから画像を取得して匿名投稿する')
    .addStringOption((option) => option.setName('link').setDescription('投稿または画像のURL').setRequired(true).setMaxLength(1000))
    .addStringOption((option) => option.setName('text').setDescription('説明文（任意）').setMaxLength(1800)),
  guildCommand('vote', '匿名で投票を作成する')
    .addStringOption((option) => option.setName('question').setDescription('投票名 (質問)').setRequired(true).setMaxLength(100))
    .addStringOption((option) => option.setName('option1').setDescription('お題1').setRequired(true).setMaxLength(40))
    .addStringOption((option) => option.setName('option2').setDescription('お題2').setRequired(true).setMaxLength(40))
    .addStringOption((option) =>
      option
        .setName('show')
        .setDescription('投票中に結果 (票数) を表示するか')
        .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })
        .setRequired(true),
    )
    .addStringOption((option) => option.setName('option3').setDescription('お題3 (任意)').setMaxLength(40))
    .addStringOption((option) => option.setName('option4').setDescription('お題4 (任意)').setMaxLength(40))
    .addStringOption((option) => option.setName('option5').setDescription('お題5 (任意)').setMaxLength(40))
    .addStringOption((option) => option.setName('duration').setDescription('自動終了時間 (例: 30=30分 / 12h=12時間 / 3d=3日。省略で無期限)').setMaxLength(8))
    .addStringOption((option) =>
      option
        .setName('multiple')
        .setDescription('1人が複数の選択肢に投票できるようにするか')
        .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }),
    ),
  guildCommand('mine', 'このチャンネルの自分の投稿を確認・編集・削除する'),
  guildCommand('reports', 'このチャンネルの未対応の通報を確認する'),
  guildCommand('help', 'このチャンネルのルールと使い方を見る'),
  guildCommand('stop', 'このチャンネルの匿名投稿受付を停止する'),
  guildCommand('panel', 'このチャンネルの案内を現在の設定でもう一度送る（誤って消したとき用）'),
  ...['メッセージに返信', 'メッセージを編集', 'メッセージを削除', '匿名つぶやき通報', '埋め込みを編集（Admin）'].map((name) =>
    new ContextMenuCommandBuilder().setName(name).setType(ApplicationCommandType.Message).setDMPermission(false),
  ),
].map((command) => ({ ...command.toJSON(), integration_types: [0] }));
