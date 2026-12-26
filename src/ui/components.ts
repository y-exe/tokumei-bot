import {
  ActionRowBuilder,
  type APIComponentInMessageActionRow,
  type APIMessageTopLevelComponent,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MenuActionItemBuilder,
  MenuActionItemStyle,
  type MessageActionRowComponentBuilder,
  MessageFlags,
  OverflowMenuBuilder,
  OverflowMenuGroupBuilder,
  SectionBuilder,
  SeparatorBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import { automaticUrlLabel, type Config, retentionLabel, urlMethodLabel } from '../domain/config.js';
import { uiEmoji } from './emojis.js';

export const emptyMentions = { parse: [] as ('users' | 'roles' | 'everyone')[] };

export { uiEmoji } from './emojis.js';

export function button(id: string, label: string, style = ButtonStyle.Secondary): ButtonBuilder {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
}
export function row<CB extends MessageActionRowComponentBuilder = ButtonBuilder>(...components: CB[]): ActionRowBuilder<CB> {
  return new ActionRowBuilder<CB>().addComponents(...components);
}
export function text(value: string): TextDisplayBuilder {
  return new TextDisplayBuilder().setContent(value);
}
// オーバーフローメニュー: 操作を1つの「…」メニューにまとめる (1グループに最大8項目)
export function menuItem(id: string, label: string, description?: string, style = MenuActionItemStyle.Default): MenuActionItemBuilder {
  const item = new MenuActionItemBuilder().setCustomId(id).setLabel(label).setStyle(style);
  return description ? item.setDescription(description) : item;
}
export function overflow(label: string, ...items: MenuActionItemBuilder[]): OverflowMenuBuilder {
  return new OverflowMenuBuilder().addGroups(new OverflowMenuGroupBuilder().setLabel(label).addComponents(...items));
}
// 折りたたみ表示: 長い説明を開閉式の項目にまとめる (コンテナ直下・1つに最大10項目)。項目内にテキストとボタン行を置ける
export function collapsibleItem(
  label: string,
  description: string | undefined,
  expanded: boolean,
  ...components: (TextDisplayBuilder | ActionRowBuilder<MessageActionRowComponentBuilder>)[]
): CollapsibleItemBuilder {
  const item = new CollapsibleItemBuilder().setLabel(label).setExpanded(expanded);
  if (description) item.setDescription(description);
  for (const component of components) 'setContent' in component ? item.addTextDisplayComponents(component) : item.addActionRowComponents(component);
  return item;
}
export function collapsible(...items: CollapsibleItemBuilder[]): CollapsibleBuilder {
  return new CollapsibleBuilder().addItems(...items);
}
export const colors = {
  info: 0x3498db,
  settings: 0x3498db,
  success: 0x2ecc71,
  warning: 0xf39c12,
  danger: 0xe53935,
  report: 0xe74c3c,
  preview: 0x3498db,
} as const;
export const legalLinks =
  '[利用規約](https://github.com/y-exe/tokumei-bot/blob/main/TERMS_OF_SERVICE.md)・[プライバシーポリシー](https://github.com/y-exe/tokumei-bot/blob/main/PRIVACY_POLICY.md)';
export function card(title: string, description: string, color: number = colors.info, icon?: string): ContainerBuilder {
  const emoji =
    icon ?? (color === colors.success ? uiEmoji.check : color === colors.warning ? uiEmoji.warning : color === colors.danger ? uiEmoji.error : uiEmoji.info);
  return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(text(`## ${emoji} ${title}\n${description}`));
}
export function payload(components: (ContainerBuilder | ActionRowBuilder<MessageActionRowComponentBuilder>)[], ephemeral = true) {
  return {
    components,
    flags: ephemeral ? MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral : MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] as ('users' | 'roles' | 'everyone')[] },
  };
}
export function panel(config: Config, preview = false): ContainerBuilder {
  const result = new ContainerBuilder().setAccentColor(config.panel.color ?? undefined);
  const heading = text(`## ${config.panel.title}\n${config.panel.description}`);
  if (config.panel.thumbnail)
    result.addSectionComponents(
      new SectionBuilder().addTextDisplayComponents(heading).setThumbnailAccessory(new ThumbnailBuilder().setURL(config.panel.thumbnail)),
    );
  else result.addTextDisplayComponents(heading);
  if (config.panel.image) result.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(config.panel.image)));
  result.addSeparatorComponents(new SeparatorBuilder());
  result.addActionRowComponents(panelButtons(config, preview));
  result.addTextDisplayComponents(text(`-# ${legalLinks}${preview && config.panel.footer ? `\n-# ${config.panel.footer}` : ''}`));
  if (!preview && config.panel.footer) result.addTextDisplayComponents(text(`-# ${config.panel.footer}`));
  return result;
}
export function panelButtons(config: Config, preview = false): ActionRowBuilder<ButtonBuilder> {
  const actions: ButtonBuilder[] = [];
  const styles = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger };
  const make = (kind: 'text' | 'image' | 'url' | 'help', fallback: ButtonStyle) => {
    const configured = config.panel[`${kind}Style`];
    const label = kind === 'url' && automaticUrlLabel(config) ? urlMethodLabel(config) : config.panel[`${kind}Label`];
    const result = button(`post:${kind}`, label, configured ? styles[configured] : fallback);
    const emoji = config.panel[`${kind}Emoji`];
    if (emoji) result.setEmoji(emoji);
    return result;
  };
  if (config.content.text) actions.push(make('text', ButtonStyle.Primary));
  if (config.content.images) actions.push(make('image', config.content.text ? ButtonStyle.Secondary : ButtonStyle.Primary));
  if (config.content.urls && config.content.providers.length) actions.push(make('url', ButtonStyle.Secondary));
  actions.push(make('help', ButtonStyle.Secondary));
  if (preview) for (const action of actions) action.setDisabled(true);
  return row(...actions);
}
export function panelPayload(config: Config) {
  return payload([panel(config)], false);
}
export function help(config: Config): ContainerBuilder {
  const result = card('サーバー固有ルール・使い方', config.policy.rules || 'サーバーのルールに従ってご利用ください。', colors.info);
  result.addSeparatorComponents(new SeparatorBuilder());
  result.addTextDisplayComponents(
    text(
      `### ${uiEmoji.check} 投稿方法\n案内のボタン、または \`/post\`・\`/image\`・\`/url\` から投稿できます。\n**編集・削除**は \`/mine\`、または投稿を右クリック・長押しして「アプリ」から行えます。\n${uiEmoji.flag} **通報・返信**も「アプリ」メニューから選べます。`,
    ),
  );
  result.addSeparatorComponents(new SeparatorBuilder());
  result.addTextDisplayComponents(
    text(
      `### ${uiEmoji.warning} 画像・動画の投稿ルール\n**NSFW（性的な露出）**：${config.content.allowNsfw ? '許可' : '拒否'}\n**NSFL（グロ・流血）**：${config.content.allowNsfl ? '許可' : '拒否'}\n拒否に設定されているカテゴリは、画像・動画の安全判定で確認します。`,
    ),
  );
  result.addSeparatorComponents(new SeparatorBuilder());
  const privacy =
    config.policy.retentionDays === 0
      ? '**投稿者対応・本文・添付情報はBotのDBに保存しません。**\n連投対策用の照合情報は一時保存します。投稿履歴を保存しないため、Botによる本人編集・削除・通報は利用できません。'
      : `投稿ログ: **${retentionLabel(config.policy.retentionDays)}**。通報内容: **${retentionLabel(config.policy.reportRetentionDays)}**。`;
  result.addTextDisplayComponents(
    text(
      `### ${uiEmoji.info} 匿名性と保存\n**他のメンバーに投稿者名は表示されません。**\n${privacy}\n-# Discord上の投稿はこの設定では削除されません。匿名の表示IDは実ユーザーIDではありません。`,
    ),
  );
  if (config.policy.rulesUrl)
    result.addActionRowComponents(row(new ButtonBuilder().setLabel('サーバールールを開く').setStyle(ButtonStyle.Link).setURL(config.policy.rulesUrl)));
  return result;
}

export function serializeComponents(components: { toJSON(): unknown }[]): APIMessageTopLevelComponent[] {
  return components.map((component) => component.toJSON()) as APIMessageTopLevelComponent[];
}
export type ActionComponent = APIComponentInMessageActionRow;
