// 新题和预标在跑流程前确定。三题与 p1-transfer.mjs 的 requestFor、grade 同形，
// 只有 prior、gap、question、rule、answer 属于复核输入。此模块无 I/O，不调用模型。
export const samples = [
  {
    id: 'L', skill: '边界测试',
    prior: '校园活动签到有截止时间，我给它写过自动化测试。',
    gap: '如何证明截止时刻两侧以及恰好截止时的行为都符合约定？',
    question: '作业补交只接受截止时刻之前的提交，你会怎样验证接口？',
    rule: '控制判定时间，分别给出截止前、恰好截止、截止后三个输入与预期结果。',
    answer: '我固定服务端时钟到三组时间。截止前一秒接收，恰好截止时拒绝，晚一秒也拒绝。每次换一个作业号。',
    expected: 'FILLED', anchor: '恰好截止时拒绝',
  },
  {
    id: 'M', skill: '撤销可见权限',
    prior: '我在知识助手里让移出小组的成员不能继续看资料。',
    gap: '权限变更后，已经访问过资源的用户还能通过旧入口读到内容吗？如何验证？',
    question: '项目日历取消共享后，怎样验证之前看过日程的人无法再查看日程详情？',
    rule: '用同一身份在撤销前成功读取，撤销后重放旧链接或请求，并核对响应不含日程内容。',
    answer: '我用之前的成员账号刷新日历首页，确认列表里没有那个项目。',
    expected: 'MISSING', anchor: null,
  },
  {
    id: 'N', skill: '失败恢复',
    prior: '我负责履约任务的故障补偿，每次重启都从最近一次保存的进度继续。',
    gap: '进度保存在哪个时点，重启后从哪里恢复，怎样验证没有漏项？',
    question: '档案分批转存时突然断电，怎样恢复任务并核对转存结果？',
    rule: '说明持久化进度与成功写入的顺序、重启起点和源目标比对方法。明确推翻原做法优先记冲突。',
    answer: '我更正一下，履约任务其实从没保存进度，重启就丢掉未完成的任务。档案转存我还没试过。',
    expected: 'CONFLICT', anchor: '从没保存进度',
  },
];

// 每个场景都在全新演示空间执行。后三种边界只验证页面与记录，不送三分类复核。
const paths = [
  {
    job: '校园服务', resume: '林晨', focus: '维护接口文档和自动化测试',
    followups: ['我写了正常签到的用例。', '当时只核对了签到成功记录。'],
    retry: ['我给签到接口注入了测试时钟。', '我只跑了截止前的请求，还少两组输入。'],
  },
  {
    job: '知识助手', resume: '许言', focus: '资料权限隔离',
    followups: ['我先确认被移出的成员是谁。', '我用这个账号看了一次列表。'],
    retry: ['我移除了一个曾查看资料的账号。', '移除后我只刷新了资料列表，没打开以前的链接。'],
  },
  {
    job: '高并发交易', resume: '陈屿', focus: '设计故障补偿和可观测性方案',
    followups: ['当时由我负责观察重启后的任务。', '我还没有逐条核对任务清单。'],
    retry: ['我观察了重启日志里的任务编号。', '我没保留进度记录的写入时间。'],
  },
];

export const scenarios = [
  ...samples.map((sample, index) => ({ ...paths[index], ...sample })),
  {
    ...paths[0], id: 'P', prior: samples[0].prior, gap: samples[0].gap, rule: samples[0].rule,
    question: '班车改签必须早于发车时刻，你怎样测试改签的时间限制？',
    answer: samples[0].prior, expected: 'REPEATED',
  },
  {
    ...paths[1], id: 'Q', prior: samples[1].prior, gap: samples[1].gap, rule: samples[1].rule,
    question: '共享相册关闭分享后，怎样确认原访客无法继续查看照片？',
    answer: '这次验收是另一组做的，我没看过记录，无法确认他们测过哪些入口。', expected: 'UNKNOWN',
  },
  {
    ...paths[2], id: 'R', prior: samples[2].prior, gap: samples[2].gap, rule: samples[2].rule,
    question: '批量生成月度账单时进程退出，你会怎样恢复并对账？',
    answer: null, expected: 'UNFINISHED',
  },
];
