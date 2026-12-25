// 评测前按题型、资料来源及引文数选样。规则只读已有标注，不访问本地资料、排名或模型输出文件。
// 每一项由事实名称、回答模式、引文模式组成。引文模式可以更严格，避免用出现术语的目录充当证明。
// 这是可复跑的事实核对代理，无法穷尽同义表达、隐含否定或发现所有额外编造的事实。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const rules = {
  'JG-10': {
    facts: [
      ['防止脏读', /(?:阻止|防止|避免|防|禁止|消除|杜绝|解决|不允许|不会|不能|隔离|不出现).{0,6}脏读|脏读.{0,5}(?:被阻止|可避免|不会发生)/],
      ['仍可能幻读', /幻读/, /(?:读取已提交|read-?committed|脏读).{0,60}幻读/],
      ['仍可能不可重复读', /不可重复读|非重复读/, /(?:读取已提交|read-?committed|脏读).{0,60}(?:不可重复读|非重复读)/],
    ],
    conflicts: [/(?:无法|不能)(?:防止|阻止|避免)脏读|(?<!不)(?:还会|仍可能|允许)脏读|(?:完全避免|同时阻止|消除|不会出现)(?:幻读|不可重复读)/],
  },
  'JG-20': {
    facts: [['调试输出使用 stderr 或文件', /stderr|标准错误|文件/, /(?:调试|日志).{0,25}(?:stderr|标准错误|文件)/]],
    conflicts: [/(?<!不|不能|避免)(?:应当|应该|可以|直接)(?:打印|输出|写)(?:入|到)?(?:stdout|标准输出)(?!以外)|^(?:标准输出|stdout)(?:或|和)/],
  },
  'JG-32': {
    facts: [
      ['超时限制调用方等待', /(?:超时|timeout|限制|结束|停止|不再|只|仅).{0,20}等待|等待.{0,10}(?:结果|时间|超时|结束)/],
      ['后台工作可能继续', /(?:任务|后台|请求|线程|调用).{0,20}(?:仍|还|继续|不响应|不会|不一定|并未|不代表|不自动|并不|没有|不保证|不能保证|未被)|(?:不会自动|不会停止|不保证|不一定|并不).{0,12}(?:任务|后台|执行|停止|取消)/],
    ],
    conflicts: [/(?:超时|任务|请求)(?:后|时)?(?:一定|必然|会|就会|都会)自动(?:停止|取消|中断|终止)/],
  },
  'JG-36': {
    facts: [['rows 是估算', /估算|估计|预估|估测|预测/, /rows.{0,44}(?:估算|估计|预估|估测|预测)/]],
    conflicts: [/^(?:rows(?:列)?|它)?(?:表示|就是|是|为)(?:实际|精确)|(?:不是|并非|而非)(?:优化器)?(?:的)?(?:估计|预估|估算)/],
  },
  'JG-41': {
    facts: [
      ['语义接近', /(?:语义|向量).{0,15}(?:相似|相近|近邻|接近|邻近|距离更近)|相近语义|相似语义/, /(?:embedding|向量).{0,40}(?:语义|相似|接近|更近)/],
      ['重排负担', /rerank|重排/, /top-?k.{0,44}(?:rerank|重排)/],
      ['模型输入成本', /token|上下文.{0,5}(?:成本|开销|长度)|提示词.{0,4}(?:消耗|长度)/, /top-?k.{0,70}(?:token|上下文|提示词)/],
      ['噪声', /噪声|噪音|无关(?:信息|文本|内容|文档|片段)|干扰/, /top-?k.{0,85}(?:噪声|噪音|无关|干扰)/],
    ],
    conflicts: [/top-?k(?:应|是)?越大越好|(?:降低|减少)(?:重排|rerank|噪声|噪音)/],
  },
  'BOOK-03': {
    facts: [
      ['数据库使用 JdbcTemplate', /jdbctemplate/, /jdbc.{1,40}jdbctemplate|jdbctemplate.{1,40}(?:数据库|jdbc|查询)/],
      ['JMS 使用 JmsTemplate', /jmstemplate/, /jms.{1,40}jmstemplate|jmstemplate.{1,40}(?:消息|jms)/],
    ],
    conflicts: [/(?:jdbc|数据库)(?:访问|操作)?(?:由|依赖|使用|用|采用|是|:|通过)*jmstemplate|jms(?:消息|处理|由|使用|用|采用|是|:|通过)*jdbctemplate/],
  },
  'BOOK-15': {
    facts: [['线程转储路径', /\/threaddump\b/, /\/threaddump.{0,24}(?:线程|thread)/]],
    conflicts: [/^(?:应|应该|需要|可)?(?:访问|使用|选择)?\/metrics\b/],
  },
  'xl-07': {
    facts: [['掉电恢复使用 redo log', /redolog|重做日志/, /(?:redolog|重做日志).{0,60}(?:故障恢复|掉电|崩溃恢复|宕机恢复)/]],
    conflicts: [/(?:掉电|故障恢复|掉电恢复)(?:主要|对应|使用|依赖|是|的是|靠|:)*(?:undolog|binlog|回滚日志|归档日志)|^(?:undolog|binlog)(?:而非|而不是|不是|负责恢复)/],
  },
  'xl-09': {
    facts: [
      ['惰性删除', /惰性(?:过期)?删除|懒删除|被动删除/],
      ['定期删除', /定期(?:过期)?删除|周期性删除/],
    ],
    conflicts: [/(?:只用|只采用|仅使用|不用|不采用)(?:定期|惰性)删除/],
  },
  'xl-14': {
    facts: [
      ['定期抽查 20 个键', /(?:20|二十)(?:个)?(?:key|键|项|数据)|(?:删除|抽查|抽取).{0,8}(?:20|二十)(?!\d)/, /(?:抽查|随机|定期删除).{0,22}(?:20|二十)(?:个)?(?:key|键)/],
      ['LRU 取 5 个值', /(?:5|五)(?:个)?(?:样本|值|数据|key|键|元素|对象)|lru.{0,15}(?:5|五)(?!\d)/, /(?:lru|抽查|随机|取样|采样).{0,24}(?:5|五)(?:个)?(?:值|键|样本|key|元素)/],
    ],
    conflicts: [/定期删除[^,。]{0,13}5个|lru[^,。]{0,16}20个/],
  },
  'xl-22': {
    facts: [['优先 Cache-Control', /cache-?control/, /cache-?control.{0,24}(?:优先|高于|覆盖)|(?:优先|以).{0,8}cache-?control/]],
    conflicts: [/(?<!非|不是)expires(?:的)?(?:优先于|高于|优先级更高|覆盖|更高)|cache-?control(?:的|优先级)*(?:低于|不如)|(?:优先采用|优先使用|优先看|优先考虑)expires/],
  },
  'xl-29': {
    facts: [
      ['等待 I/O 时阻塞', /阻塞|堵塞|blocked/, /(?:阻塞|blocked).{0,35}(?:等待|输入|事件|i\/o)/],
      ['读端 fd[0]', /fd\[0\]/, /(?:读端|读取|读出).{0,6}fd\[0\]|fd\[0\].{0,12}读/],
    ],
    conflicts: [/(?<!不)(?:处于|属于|进入|为|是)就绪(?:态|状态)|(?<!不)(?:读取|读端|从)(?:描述符|为|是|:)*fd\[1\]/],
  },
  'la-01': {
    facts: [
      ['equals 比较小数位', /scale|精度|小数(?:位|点后)|标度/, /equals.{0,35}(?:scale|精度|小数位|标度)/],
      ['按值 compareTo', /compareto/, /compareto.{0,30}(?:值|大小)|(?:值|大小).{0,30}compareto/],
    ],
    conflicts: [/equals(?:会|只|仅)*(?:忽略|不考虑|不比较)(?:scale|精度|小数位)|compareto(?:还|也|同样)*(?:要求|比较)(?:scale|精度)/],
  },
  'la-10': {
    facts: [
      ['堆对象用 jmap', /jmap/, /jmap.{0,30}(?:堆|转储)|(?:堆|转储).{0,30}jmap/],
      ['线程用 jstack', /jstack/, /jstack.{0,30}线程|线程.{0,30}jstack/],
    ],
    conflicts: [/(?:堆|堆对象|堆内存|内存)(?:快照|分析|转储|用|使用|选|:)*jstack|线程(?:栈|调用栈|快照|用|使用|选|:)*jmap/],
  },
  'la-16': {
    facts: [
      ['后台线程同步', /后台(?:的|子|工作)?线程|bio(?:线程)?|异步线程|子线程/, /(?:后台|子线程|bio线程).{0,26}(?:fsync|同步|刷盘)|(?:fsync|同步|刷盘).{0,26}(?:后台|子线程|bio线程)/],
      ['通常最多一秒', /(?<!\d)(?:1|一)(?:个)?秒|(?<!\d)1s\b/, /(?:丢失|丢掉|损失|丢).{0,17}(?:一|1)秒/],
    ],
    conflicts: [/(?:由|使用|是|在)主线程(?:执行|完成|同步|刷盘)|(?:零丢失|不会丢失|不丢数据)/],
  },
  'la-20': {
    facts: [
      ['utf8mb4', /utf-?8mb4/],
      ['最大四字节', /(?:4|四)(?:个)?(?:字节|bytes?)/, /utf-?8mb4.{0,36}(?:4|四)(?:个)?(?:字节|bytes?)|(?:4|四)(?:个)?字节.{0,25}utf-?8mb4/],
    ],
    conflicts: [/最多(?:支持|编码|使用|占用|占)*(?:3|三)(?:个)?字节/],
  },
  'la-23': {
    facts: [
      ['有零位可确定不存在', /(?:0|零|否).{0,26}(?:不存在|没有|不在|未加入|不属于|没加入|未插入|没出现|未出现)|(?:一定|必然|肯定|确定)(?:不在|不存在|没有)/],
      ['全一只代表可能存在', /(?:全|都|均|所有|1).{0,25}(?:可能|不一定|不能确定|误判|不能保证|不代表|无法确定)|(?:可能存在|可能有|不一定存在|可能在)/],
    ],
    conflicts: [/(?:全|都|均|所有).{0,12}(?:为1|是1|一)(?:时|则|就|说明|表示|代表)*(?:必然|一定|肯定|绝对|确定|必定)(?:存在|有|在)/],
  },
  'la-26': {
    facts: [['根、顶级、权威顺序', /根.{0,28}(?:顶级|顶层|tld|一级域名).{0,26}权威/]],
    conflicts: [/根.{0,10}权威.{0,10}(?:顶级|tld)/],
  },
  'lb-03': {
    facts: [
      ['只读资料使用 Resources', /resources?|资源/, /(?:resources?|资源).{0,27}(?:数据|只读|内容|文件)/],
      ['提示模板使用 Prompts', /prompts?|提示词|提示模板/, /prompts?.{0,24}(?:模板|复用)|提示词模板/],
    ],
    conflicts: [/(?:只读表结构|表结构)(?:用|由|使用|通过|采用|:)*prompts?|(?:审查|提示)模板(?:用|由|使用|通过|采用|:)*resources?/],
  },
  'lb-08': {
    facts: [
      ['召回', /召回|recall/],
      ['延迟', /延迟|时延|latency|查询(?:时间|耗时)|检索(?:时间|耗时)/],
    ],
    conflicts: [/(?:不必|不用|不需)(?:要)?(?:关注|观察|看)(?:召回|延迟|时延)/],
  },
  'lb-11': {
    facts: [
      ['客户端发起', /(?:客户端|浏览器).{0,16}(?:发起|请求|建立|创建|打开)|(?:发起|建立).{0,12}(?:客户端|浏览器)/, /(?:客户端|浏览器).{0,26}(?:发起|建立|请求)/],
      ['SSE 类型', /text\/event-stream/],
      ['单向推送', /单向|单工|不能双向|无法双向|不支持双向|不是双向|非双向|只能由(?:服务器|服务端)/],
    ],
    conflicts: [/^(?:连接)?(?:由)?(?:服务器|服务端)(?:主动)?(?:建立|发起)|(?<!不|无|不支)(?:可以|是|能|支持)双向(?:通信|发送|传输|推送)/],
  },
  'lb-17': {
    facts: [['候选类声明文件', /autoconfiguration\.imports\b/]],
    conflicts: [/^(?:应|需要|通过|在|使用|写入|是|改用)*(?:meta-inf\/)?spring\.factories\b/],
  },
  'lb-22': {
    facts: [['选举超时随机化', /随机.{0,18}(?:超时|时长|时间|延时|等待|延迟|间隔|退避)|(?:超时|时间|等待|延迟|间隔|选举).{0,18}随机/]],
    conflicts: [/(?:统一|设置相同|固定)(?:的)?(?:选举)?超时时间/],
  },
  'lb-27': {
    facts: [
      ['允许突发用令牌桶', /令牌桶|tokenbucket/, /(?:令牌桶|tokenbucket).{0,28}突发|突发.{0,28}(?:令牌桶|tokenbucket)/],
      ['严格速率用漏桶', /漏桶|漏水桶|leakybucket/, /(?:漏桶|漏水桶|leakybucket).{0,30}(?:速率|严格|平滑|恒定|匀速)|(?:速率|严格|平滑|恒定|匀速).{0,30}(?:漏桶|漏水桶|leakybucket)/],
    ],
    conflicts: [/(?:高峰|突发|短时流量)(?:流量|场景|的|接口|用|使用|适合|选|采用|:)*(?:漏桶|漏水桶)|(?:限制每秒吞吐量|供应商|严格限速)(?:的|接口|使用|适合|选|用|采用|:)*令牌桶/],
  },
};

const load = file => JSON.parse(readFileSync(
  new URL('../backend/src/test/resources/rag-corpus/' + file + '.json', import.meta.url), 'utf8')).cases;
const select = (rows, group, topic) => rows.filter(c => Object.hasOwn(rules, c.id)).map(c => ({
  id: c.id, question: c.question, group, topic: topic ?? c.topic, split: c.split ?? null,
  kind: c.kind ?? (c.evidence.length === 1 ? 'single' : 'multiple'),
  evidenceCount: c.evidence.length, facts: rules[c.id].facts.map(([label]) => label),
}));

export const examples = [
  ...['javaguide','books','xiaolin'].flatMap(n => select(load(n + '/cases'), 'original', n)),
  ...select(load('global-cases'), 'added'),
];
assert.deepEqual(new Set(examples.map(c => c.id)), new Set(Object.keys(rules)));
assert(examples.length === 24 && examples.every(c => c.evidenceCount && c.question));

// 先对原始字符串作包含检查，再对事实关键词统一全半角、大小写与排版。不能用规范化文本修复错误引文。
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s*`“”「」]/gu, '');

export function grade(id, reply, contexts, negative = false) {
  const rule = negative ? { facts: [], conflicts: [] } : Object.hasOwn(rules, id) && rules[id];
  assert(rule, 'Unknown positive case');
  assert(Array.isArray(contexts) && contexts.every(s => typeof s === 'string'));
  const valid = typeof reply?.refused === 'boolean' && typeof reply.answer === 'string'
    && Array.isArray(reply.citations);
  const refused = valid && reply.refused;
  const citations = valid ? reply.citations : [];
  const answer = valid ? reply.answer.trim() : '';
  const issues = new Set();
  const result = { valid, refused, correct: false, supported: false, passed: false,
    matched: 0, facts: rule.facts.length, citations: citations.length, verified: 0, supportedFacts: 0 };
  if (!valid) {
    issues.add('INVALID_REPLY');
  } else if (refused) {
    if (answer || citations.length) issues.add('REFUSAL_WITH_CONTENT');
    if (!negative) issues.add('FALSE_REFUSAL');
    result.correct = result.passed = !issues.size;
  } else {
    if (!answer) issues.add('EMPTY_ANSWER');
    if (!citations.length) issues.add('MISSING_CITATIONS');
    if (negative) issues.add('FAILED_TO_REFUSE');
    const evidence = [];
    for (const item of citations) {
      if (!Number.isSafeInteger(item?.id) || item.id < 1 || item.id > contexts.length) {
        issues.add('INVALID_SOURCE');
      } else if (typeof item.quote !== 'string' || !item.quote.trim() || !contexts[item.id - 1].includes(item.quote)) {
        issues.add('QUOTE_NOT_FOUND');
      } else {
        evidence.push(normalize(item.quote));
      }
    }
    result.verified = evidence.length;
    if (!negative && answer) {
      const body = normalize(answer);
      const conflicts = rule.conflicts.some(re => re.test(body));
      if (conflicts) issues.add('CONTRADICTION');
      for (const [, value, support = value] of rule.facts) {
        if (value.test(body)) result.matched++;
        if (evidence.some(q => support.test(q))) result.supportedFacts++;
      }
      if (result.matched < result.facts) issues.add('MISSING_FACT');
      if (result.supportedFacts < result.facts) issues.add('UNSUPPORTED_FACT');
      const unrelated = evidence.some(q => !rule.facts.some(([, value, support = value]) => support.test(q)));
      if (unrelated) issues.add('UNRELATED_QUOTE');
      result.correct = !conflicts && result.matched === result.facts;
      // 引用单列度量对预标事实的支持。回答是否正确由 correct 另计。
      result.supported = result.supportedFacts === result.facts && !unrelated && result.verified === citations.length;
      result.passed = result.correct && result.supported;
    }
  }
  return { ...result, issues: [...issues] };
}
