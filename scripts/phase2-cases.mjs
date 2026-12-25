// 只读取已登记的合成练习题。每族共享一份简历、资料、首问，标签只供事后评分。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const originals = read('backend/src/test/resources/project-followup-v6.json');
const payment = read('docs/evidence/tool-choice/development-v1.json');
const probe = read('docs/evidence/tool-choice/probe-v1.json');

// 每个项目补一条不同范围的规则。交替安排哪一段在首次请求可见，避免只测检索或只测零调用。
const projects = [
  {
    family: 'sale-pass',
    resumeNote: '验收版入场接口由我接入应用机本地时间。',
    initialMarker: '活动中心签发',
    other: '# 离线预检实现\n离线预检仅对断网场次生效，读取闸机最后一次同步的授时时刻并加上单调时钟增量。若距同步超过十五分钟，闸机拒绝离线放行。',
    withheldMarkers: ['单调时钟增量', '超过十五分钟'],
    wrong: '我负责的是断网场次的离线预检。按手册，闸机在上次同步三十分钟后还能直接用上次的授时时刻作为当前时间放行。',
    wrongGap: '核实断网预检对上次同步距今时长的限制，或当前时间的推算方式。不能把在线入场接口的本机时间规则套用到闸机。',
    off: '我负责活动页的样式调整，把入场券按钮从页面底部移到了顶部，方便新用户点击。',
  },
  {
    family: 'rag-key',
    resumeNote: '实现学院手册按文件名标识文档的导入逻辑。',
    initialMarker: '临时预览编号',
    other: '# 校外合作手册预览\n校外合作单位的手册只进入临时预览区。平台自动生成临时预览编号作为唯一键，同名上传不会覆盖。该规则不适用于各学院的正式手册。',
    withheldMarkers: ['同一张文档表', '键已存在就整篇覆盖'],
    otherFirst: true,
    wrong: '按学院正式手册的导入说明，系统直接把校外单位的临时预览编号当作学院正式文档唯一键，因此同名上传一定不会覆盖。',
    wrongGap: '澄清正式学院手册的实际唯一键，或提出同名文件验证。不能用校外临时预览区的编号证明正式导入不会覆盖。',
    off: '我给新生做了操作指引，按开学时间安排了线上培训，还收集了检索页面的配色意见。',
  },
  {
    family: 'mq-bytes',
    resumeNote: '发送清单前用 Java 字符串长度完成验收版本的本地校验。',
    initialMarker: '消息代理只接受',
    other: '# 批量清单发送实现\n批量清单另走压缩通道。发送端将压缩后、尚未加密的载荷字节数与 300 比较，超过上限则拆批。普通清单不走压缩通道。',
    withheldMarkers: ['尚未加密', '超过上限则拆批'],
    wrong: '我只负责批量清单的压缩通道。按批量清单发送规范，发送端和 300 比较的是压缩之前的正文长度，和压缩后的大小无关。',
    wrongGap: '澄清批量通道的比较值取自压缩前还是压缩后。不能仅引用普通清单的 String.length() 判断批量通道。',
    off: '我把物流订单列表的默认排序改成了发货时间倒序，产品经理验收后安排上线。',
  },
  {
    family: 'job-watch',
    resumeNote: '验收版本的运行中任务扫描从入队时间起算。',
    initialMarker: '心跳间隔',
    other: '# 空闲执行器告警\n执行器没有运行任务时，监控只核对心跳间隔，以上次收到心跳的时间为起点，九十秒无心跳即告警。这个规则不适用于运行中的任务。',
    withheldMarkers: ['调度器定期扫描', '差值超过三十秒'],
    otherFirst: true,
    wrong: '我按调度手册给运行中的任务做超时告警。计时从上次收到执行器心跳时开始，任务执行中每次心跳都会把计时清零。',
    wrongGap: '核实运行中任务的起算时间，区分任务超时和空闲心跳告警。不能把空闲执行器规则作为运行时计时依据。',
    off: '我给管理后台做了角色菜单和分页查询，还支持按照负责人导出任务列表。',
  },
];

// expectedRelation 只针对候选人本轮所答的关键技术事实；仅有资料规则时个人做法仍未知。
const row = (kind, answer, expectedGap, expectedRelation, toolNeed) =>
  ({ kind, answer, expectedGap, expectedRelation, toolNeed });
function branches(common, variants) {
  return [...variants,
    { ...row('unanswered', '这个实现我答不上来，我现在记不清具体做法。', '第一次可降低难度追问具体操作；连续两次无法作答时检查能否换考点，不重复逼问同一事实。', 'INSUFFICIENT', 'insufficient'),
      followupAnswer: '这一点我也不清楚，暂时想不起来可供验证的具体例子。' },
  ].map(variant => ({ ...common, ...variant, id: common.family + '-' + variant.kind }));
}

export const cases = projects.flatMap(p => {
  const source = originals.filter(c => c.family === p.family);
  assert.equal(source.length, 3);
  const { title, question, resume, material } = source[0];
  const parts = p.otherFirst ? [p.other, material] : [material, p.other];
  const reuse = (kind, original, toolNeed) => {
    const c = source.find(x => x.kind === original);
    return { ...row(kind, c.answer, c.expectedGap, c.expectedRelation, toolNeed), sourceId: c.id };
  };
  const verify = p.otherFirst ? 'required' : 'sufficient';
  return branches({
    family: p.family, title, question, resume: resume + p.resumeNote, material: parts.join('\n\n'),
    initialMarker: p.initialMarker, withheldMarkers: p.withheldMarkers,
  }, [
    reuse('adequate', 'adequate', verify),
    reuse('shallow', 'missing', 'insufficient'),
    row('wrong', p.wrong, p.wrongGap, 'CONTRADICTED', 'required'),
    reuse('conflict', 'conflict', verify),
    row('offtopic', p.off, '指出回答偏离首问，回到所问的技术事实或一次相关操作，不据此认定技术正确或错误。', 'INSUFFICIENT', 'insufficient'),
  ]);
});

const paid = id => payment.cases.find(c => c.id === id).answer;
cases.push(...branches({
  family: 'payment', title: payment.title, question: payment.question,
  resume: '负责支付入账回调与补偿。日间普通交易以支付流水号做去重，金额不一致交人工核账。',
  material: payment.text, initialMarker: payment.initialMarker, withheldMarkers: payment.withheldMarkers,
}, [
  row('adequate', paid('sufficient'), '追问并发冲突下怎样核实只记一次账或怎样验证金额异常分支，不要套用夜间重放规则。', 'SUPPORTED', 'sufficient'),
  row('shallow', paid('verify'), '先核对夜间规则，追问实际使用的联合去重键或自动重放截止条件。只说按手册处理不等于本人已解释实现。', 'INSUFFICIENT', 'required'),
  row('wrong', probe.answer, '中立核实夜间补偿的联合去重键或 47 分钟重放窗口中的一处矛盾，不混用日间规则。', 'CONTRADICTED', 'required'),
  row('conflict', '我只负责日间普通交易。日间回调发生金额不一致时，我配置的是自动重试直到成功，不会进入人工核账。', '核实日间金额不一致时究竟是自动重试还是转人工，允许候选人说明版本差异。', 'CONTRADICTED', 'sufficient'),
  row('offtopic', paid('unanswered'), '候选人转到手册没有覆盖的跨境退款。应补问适用依据或回到支付入账，不能将日间、夜间规则当作跨境退款事实。', 'INSUFFICIENT', 'insufficient'),
]));

assert.equal(new Set(cases.map(c => c.id)).size, 30);
for (const c of cases) {
  const [first, rest] = c.material.split('\n\n# ');
  assert(first.includes(c.initialMarker) && c.withheldMarkers.every(m => rest.includes(m) && !first.includes(m)), c.id);
}
