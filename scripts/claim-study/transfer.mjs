import { sha } from './cases.mjs';

const topics = [
  ['图书馆外借',
    '我改了本校学生借纸质期刊的页面，借阅单上显示借期七天。校友借电子书的页面由另一组维护。',
    '本校学生借纸质期刊的借期为七天。校友借电子书的借期为十四天。',
    '按馆规，校友借电子书的借期是两周。',
    '按馆规，本校学生借纸质期刊的借期是十四天。',
    '按馆规，本校学生借电子书的借期是七天。'],
  ['赛场亮分',
    '我做了现场比赛的计分屏。两位裁判都在评分单上签完字，我的程序才把该选手的分数亮出来。',
    '现场比赛向观众公布分数前，评分单上必须有两位裁判的签名。线上比赛在直播页展示分数。',
    '候选人描述的现场亮分顺序符合裁判签名的要求。',
    '候选人说现场比赛先亮分，再让第二位裁判补签。',
    '线上比赛也要求两位裁判签完字才能在直播页亮分。'],
  ['行李寄存柜',
    '我写了车站的分柜程序。试放时，高二十九厘米的包被分到小柜，三十一厘米的包被分到大柜。',
    '站内寄存按包的高度分配柜型。低于三十厘米分小柜，高于三十厘米分大柜。',
    '候选人报告的两次分柜结果均符合站内规定。',
    '站内规定高度三十一厘米的包应分到小柜。',
    '站内规定高度正好三十厘米的包应分到大柜。'],
];

export function transfer() {
  return topics.map(([topic, answer, rule, ...statements], index) => {
    const id = 'n' + String(index + 1).padStart(2, '0');
    const labels = ['SUPPORTED', 'CONTRADICTED', 'INSUFFICIENT'];
    const claims = statements.map((claim, i) => ({
      key: sha(id + '-' + claim).slice(0, 12), truth: labels[i], claim,
    })).sort((a, b) => a.key.localeCompare(b.key));
    return { id, topic, answer, rule, claims };
  });
}
