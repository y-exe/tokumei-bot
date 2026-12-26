import { ButtonBuilder, ButtonStyle, ContainerBuilder, SectionBuilder, SeparatorBuilder, SeparatorSpacingSize } from 'discord.js';
import type { Config } from '../domain/config.js';
import { UserError } from '../domain/errors.js';
import type { PollRow } from '../infra/store.js';
import { button, card, colors, legalLinks, row, text } from './components.js';
import { type EmojiKey, uiEmoji } from './emojis.js';

export const pollMaxOptions = 5;

// 選択肢の番号 (起動時にTwemojiから登録したアプリ絵文字。未登録時はunicode代替)
export const pollOptionMark = (index: number): string => uiEmoji[`poll${index + 1}` as EmojiKey] ?? '❓';

// ゲージ: 7セグメント×4分割の塗り絵文字 (約3.6%刻み)。両端は丸いキャップ、中間は四角で繋げる
export const gaugeSegments = 7,
  gaugeSteps = 4;
export function gauge(ratio: number, segments = gaugeSegments): string {
  const units = Math.max(0, Math.min(segments * gaugeSteps, Math.round(ratio * segments * gaugeSteps)));
  return Array.from({ length: segments }, (_, i) => {
    const state = Math.max(0, Math.min(gaugeSteps, units - i * gaugeSteps));
    const side = i === 0 ? 'L' : i === segments - 1 ? 'R' : 'M';
    return uiEmoji[`gauge${side}${state}` as EmojiKey];
  }).join('');
}

export interface PollData {
  question: string;
  options: string[];
  // 投票中に票数を表示するか (終了後は常に表示)
  showResults: boolean;
  // 1人が複数の選択肢に投票できるか
  multiple: boolean;
  endsAt: number | null;
  ended: boolean;
}
export interface PollTally {
  // 選択肢ごとの票数
  counts: number[];
  // 投票した人数 (重複なし)
  voters: number;
  // 総票数 (複数選択ではvotersを超える)
  votes: number;
}

// DB行から表示用データへ
export function pollData(row: PollRow): PollData {
  return {
    question: row.question,
    options: row.options,
    showResults: row.show_results,
    multiple: row.multiple,
    endsAt: row.ends_at ? row.ends_at.getTime() : null,
    ended: row.ended_at !== null,
  };
}

// 自動終了時間の解釈: 30 (=分) / 90m / 12h / 3d
export function parsePollDuration(value: string): Date {
  const match = value.match(/^(\d+)([smhd]?)$/);
  if (!match) throw new UserError('自動終了時間は「30」(分)、「12h」(時間)、「3d」(日)の形式で指定してください。');
  const amount = Number(match[1]);
  const unit = match[2] || 'm';
  const seconds = unit === 's' ? amount : unit === 'h' ? amount * 3600 : unit === 'd' ? amount * 86400 : amount * 60;
  if (seconds < 60) throw new UserError('自動終了時間は1分以上にしてください。');
  if (seconds > 30 * 86400) throw new UserError('自動終了時間は30日以内にしてください。');
  return new Date(Date.now() + seconds * 1000);
}

// 選択肢のテキスト (終了済みはこれだけ、進行中はSectionの右に投票ボタン)
export function pollOptionText(poll: PollData, tally: PollTally, total: number, index: number, segments = gaugeSegments): string {
  const mark = pollOptionMark(index);
  const label = poll.options[index] ?? '';
  if (!poll.ended && !poll.showResults) return `${mark} **${label}**\n-# 🔒 票数は終了後に表示されます`;
  const count = tally.counts[index] ?? 0;
  const ratio = total > 0 ? count / total : 0;
  return `${mark} **${label}**\n-# ${gauge(ratio, segments)} **${Math.round(ratio * 100)}%** ・ ${count}票`;
}

// !vote のテキスト引数を解釈する: 「投票名 q1:選択肢 q2:選択肢 r:on/off m:on/off d:30m」
// 値に空白を含めたい場合はキーの続きとしてつなげる (例: q3:不登校 又はニート)
export function parseVoteText(value: string): { question: string; options: string[]; showResults: boolean; multiple: boolean; endsAt: Date | null } {
  const buckets: Record<string, string[]> = {};
  let current: string | null = null;
  for (const token of value.trim().split(/\s+/)) {
    const keyed = token.match(/^(q[1-5]|r|m|d):([\s\S]*)$/);
    if (keyed) current = keyed[1]!;
    else if (current === null) current = 'question';
    buckets[current] ??= [];
    const bucket = buckets[current]!;
    bucket.push(keyed ? keyed[2]! : token);
  }
  const question = (buckets.question ?? []).join(' ').trim();
  const options = [1, 2, 3, 4, 5].map((n) => (buckets[`q${n}`] ?? []).join(' ').trim()).filter((value) => value.length > 0);
  const rawResults = (buckets.r ?? []).join(' ').trim().toLowerCase();
  if (rawResults && !['true', 'false', 'on', 'off'].includes(rawResults)) throw new UserError('表示設定 (r:) は true/false または on/off で指定してください。');
  const showResults = !rawResults || rawResults === 'true' || rawResults === 'on';
  const rawMultiple = (buckets.m ?? []).join(' ').trim().toLowerCase();
  if (rawMultiple && !['true', 'false', 'on', 'off'].includes(rawMultiple))
    throw new UserError('複数選択 (m:) は true/false または on/off で指定してください。');
  const multiple = rawMultiple === 'true' || rawMultiple === 'on';
  const duration = (buckets.d ?? []).join(' ').trim();
  const endsAt = duration ? parsePollDuration(duration) : null;
  return { question, options, showResults, multiple, endsAt };
}

// 選択肢の行: テキストの右に投票ボタン (Section + Button accessory)
export function pollOptionSection(pollId: string, poll: PollData, tally: PollTally, total: number, index: number, segments = gaugeSegments): SectionBuilder {
  return new SectionBuilder()
    .addTextDisplayComponents(text(pollOptionText(poll, tally, total, index, segments)))
    .setButtonAccessory(new ButtonBuilder().setCustomId(`pollvote:${pollId}:${index}`).setLabel('投票する').setStyle(ButtonStyle.Primary));
}

// フッターの状態テキスト
function pollFooterText(poll: PollData, tally: PollTally, total: number): string {
  const ends = poll.endsAt ? Math.floor(poll.endsAt / 1000) : null;
  const status = poll.ended
    ? `-# ${uiEmoji.check} **終了した投票**${ends ? ` ・ 終了: <t:${ends}:f>` : ''}`
    : `-# ${uiEmoji.time} 自動終了: ${poll.endsAt ? `<t:${ends}:R> (<t:${ends}:f>)` : 'なし'}${poll.multiple ? ' ・ 複数選択可' : ''}`;
  // 合計投票数はどちらのモードでもリアルタイム表示。個別の票数はshowResultsがfalseなら伏せる
  const voters = `-# ${uiEmoji.reporter} ${tally.voters}人が投票${poll.ended || poll.showResults ? ` (総${total}票)` : ''}`;
  return `${status}\n${voters}`;
}

// フッターの行: 状態テキストの右に投票の取り消し
function pollFooterSection(pollId: string, poll: PollData, tally: PollTally, total: number): SectionBuilder {
  return new SectionBuilder()
    .addTextDisplayComponents(text(pollFooterText(poll, tally, total)))
    .setButtonAccessory(button(`pollcancel:${pollId}`, '投票を取り消す', ButtonStyle.Secondary));
}

// 本家寄せの投票カード。endedなら結果表示のみ
export function pollView(poll: PollData, tally: PollTally, pollId = ''): ContainerBuilder {
  const container = new ContainerBuilder();
  container.addTextDisplayComponents(text(`## ${uiEmoji.count} 匿名投票`));
  container.addTextDisplayComponents(text(`**${poll.question}**`));
  container.addSeparatorComponents(new SeparatorBuilder());
  const total = tally.votes;
  const divider = () => new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small);
  for (const [index] of poll.options.entries()) {
    if (poll.ended) container.addTextDisplayComponents(text(pollOptionText(poll, tally, total, index)));
    else container.addSectionComponents(pollOptionSection(pollId, poll, tally, total, index));
    // 区切りは選択肢の間だけにして、フッター前は1本にまとめる
    if (index < poll.options.length - 1) container.addSeparatorComponents(divider());
  }
  container.addSeparatorComponents(new SeparatorBuilder());
  if (poll.ended) {
    // 終了済みは操作ボタンが無いので、終了状態の横にヘルプ・詳細を置く
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(text(pollFooterText(poll, tally, total)))
        .setButtonAccessory(button('pollhelp', pollHelpLabel, ButtonStyle.Secondary)),
    );
  } else {
    container.addSectionComponents(pollFooterSection(pollId, poll, tally, total));
    container.addActionRowComponents(
      row(button(`pollend:${pollId}`, '投票を終了(投票開始者のみ)', ButtonStyle.Danger), button('pollhelp', pollHelpLabel, ButtonStyle.Secondary)),
    );
  }
  container.addTextDisplayComponents(text(`-# ${legalLinks}`));
  return container;
}

// 終了のお知らせの結果部分: 一番票の入った選択肢を「投票を見る」ボタン付きで表示 (0票なら何も出さない)
// 最多票が並んだら勝敗は付けず「結果は引き分けでした」とだけ伝える
export function pollEndResultView(poll: PollData, tally: PollTally, url: string): ContainerBuilder | null {
  if (tally.voters <= 0) return null;
  const top = tally.counts.reduce((best, count, index) => (count > tally.counts[best]! ? index : best), 0);
  const tied = tally.counts.filter((count) => count === tally.counts[top]).length > 1;
  const section = new SectionBuilder()
    .addTextDisplayComponents(text(tied ? '結果は引き分けでした。' : pollOptionText(poll, tally, tally.votes, top)))
    .setButtonAccessory(new ButtonBuilder().setLabel('投票を見る').setStyle(ButtonStyle.Link).setURL(url));
  return new ContainerBuilder().addSectionComponents(section);
}

// 案内の「ヘルプ・詳細」と同じラベル (server設定のpanel.helpLabel既定値と揃えている)
export const pollHelpLabel = 'ヘルプ・詳細';

// 投票の「ヘルプ・詳細」: 案内のヘルプと同じ構成で、内容は匿名投票用にカスタマイズ
export function pollHelp(config: Config): ContainerBuilder {
  const result = card('投票のルール・使い方', config.policy.rules || 'サーバーのルールに従ってご利用ください。', colors.info);
  result.addSeparatorComponents(new SeparatorBuilder());
  result.addTextDisplayComponents(
    text(`### ${uiEmoji.check} 投票の方法
選択肢の**「投票する」**を押して投票します。1人1票で、別の選択肢を押すと票を変更、**「投票を取り消す」**で取り消せます。
開始者が**複数選択を許可**した投票では、複数の選択肢に投票できます。同じ選択肢をもう一度押すと、その票だけ外れます。
開始者は**「投票を終了」**で締め切れます。自動終了が設定されているときは、その時刻に結果が開票されます。`),
  );
  result.addSeparatorComponents(new SeparatorBuilder());
  result.addTextDisplayComponents(
    text(`### ${uiEmoji.count} 結果の表示
ゲージと票数はリアルタイムで更新されます。開始者が**票数を非表示**にした投票では、投票人数だけが表示され、票数は終了後に開票されます。`),
  );
  result.addSeparatorComponents(new SeparatorBuilder());
  result.addTextDisplayComponents(
    text(`### ${uiEmoji.info} 匿名性と保存
**投票した人の名前が表示されることはありません。**
投票の記録は本人確認用の匿名キーのみで、実ユーザーIDは保存しません。投票データは**作成から60日・終了後7日**でBotのDBから削除されます。
-# 開始者は「ユーザーが/voteを使用」として表示されます (!voteでの作成なら非公開)。`),
  );
  if (config.policy.rulesUrl)
    result.addActionRowComponents(row(new ButtonBuilder().setLabel('サーバールールを開く').setStyle(ButtonStyle.Link).setURL(config.policy.rulesUrl)));
  return result;
}

// 投票時の本人向け確認 (ephemeral)。票の変更はタイトルを変える
export function pollVotedView(poll: PollData, choices: number[], changed = false): ContainerBuilder {
  const picked = choices.map((index) => `${pollOptionMark(index)} ${poll.options[index]}`).join('\n');
  return card(
    changed ? '票を変更しました' : '投票しました',
    `${picked}\n-# 投票は匿名で記録されます。選択肢の「投票する」で変更、取り消すボタンで取り消せます。`,
    colors.success,
  );
}
