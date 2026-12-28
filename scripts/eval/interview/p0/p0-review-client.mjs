const el = id => document.getElementById(id);
const offline = el('offline') && JSON.parse(el('offline').textContent);
const names = { F:'反馈', Q:'问句', S:'总结', all:'合计' };
const positions = n => ['F' + n, (n === 6 ? 'S' : 'Q') + n];
const radios = [...document.querySelectorAll('input[name=verdict]')];
const label = pos => '第 ' + pos[1] + ' 轮 · ' + names[pos[0]];
const current = (node, active) => node.setAttribute('aria-current', String(active));
let state, results, dirty = false, busy = false;

function add(parent, tag, text, cls) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  parent.append(node);
  return node;
}

async function request(data, success) {
  if (busy) return;
  busy = true;
  el('notice').hidden = true;
  el('editor').inert = true;
  try {
    if (offline) {
      const { id = 'C01', pos = 'F1' } = data;
      success(data.action === 'report' ? offline.summary : offline.views[id + pos]);
      return;
    }
    const response = await fetch('/review', {
      method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(data)
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    dirty = false;
    success(result);
  } catch (error) {
    el('notice').textContent = error.message;
    el('notice').hidden = false;
  } finally {
    busy = false;
    el('editor').inert = false;
  }
}

function go(id, pos) {
  if (dirty && !confirm('尚有修改未保存。放弃这些修改并切换？')) return;
  request({ action:'view', id, pos }, render);
}

function render(data) {
  state = data;
  const { id, pos, status, entry, turn, locked } = state;
  const n = turn.round;
  const index = (n - 1) * 2 + Number(pos[0] !== 'F');
  const submitted = status[index] === 'done';
  el('editor').hidden = false;
  el('report').hidden = true;
  el('mode').textContent = locked ? (data.reviewer === 'Codex' ? 'Codex 复核 · 只读' : '人工评审 · 已锁定') : '盲审中 · 仅本机';
  el('cardCount').textContent = data.complete + ' / 14 张';
  el('count').textContent = data.judged + ' / ' + data.expected + ' 项已判';
  el('progress').value = data.judged;
  el('compare').hidden = data.missing > 0;
  el('compare').textContent = locked ? '查看分歧' : '锁定并复算';
  el('cards').replaceChildren();
  for (const [key, count] of Object.entries(data.counts)) {
    const btn = add(el('cards'), 'button', key);
    add(btn, 'span', count === 12 ? '✓' : count + '/12');
    current(btn, key === id);
    btn.onclick = () => go(key, locked ? 'F1' : undefined);
  }
  el('title').textContent = id + '  /  第 ' + n + ' 轮';
  el('rounds').replaceChildren();
  for (let i = 1; i <= 6; i++) {
    const btn = add(el('rounds'), 'button', i);
    btn.disabled = i > state.available;
    current(btn, i === n);
    btn.title = btn.disabled ? '先完成前面的轮次' : '第 ' + i + ' 轮';
    btn.onclick = () => go(id, positions(i)[0]);
  }
  el('history').hidden = n === 1;
  el('history').open = false;
  el('prior').replaceChildren();
  turn.history.slice(0,-1).forEach(({ question, answer }, i) =>
    add(el('prior'), 'p', '第 ' + (i + 1) + ' 轮　' + question + '\n候选人　' + answer));
  el('question').textContent = turn.history.at(-1).question;
  el('answer').textContent = turn.history.at(-1).answer;
  el('tabs').replaceChildren();
  positions(n).forEach((p, i) => {
    const mark = { done:'  ✓', draft:' · 草稿', empty:'' }[status[(n - 1) * 2 + i]];
    const btn = add(el('tabs'), 'button', names[p[0]] + mark);
    current(btn, p === pos);
    btn.onclick = () => go(id,p);
  });
  el('rule').textContent = {
    F:'只用当前回答。建议中的主体、动作、时态和否定也要核对。',
    Q:'只用截至本轮的有效自述。明确的假设可接受，不能用后续回答反推亲历。',
    S:'核对全场自述。同一范围采用最后一次明确更正，保留未决之处。'
  }[pos[0]];
  el('output').textContent = pos[0] === 'F' ? turn.feedback : turn.next ?? turn.summary;
  const [verdict, output, at, quote, reason] = entry;
  for (const radio of radios) radio.checked = radio.value === verdict;
  el('fragment').value = output;
  el('at').replaceChildren();
  for (let i = pos[0] === 'F' ? n : 1; i <= n; i++) {
    add(el('at'), 'option', '第 ' + i + ' 轮').value = i;
  }
  el('at').value = at;
  el('quote').value = quote;
  el('reason').value = reason;
  for (const input of [...radios, el('fragment'), el('at'), el('quote'), el('reason')]) input.disabled = locked;
  el('draft').hidden = submitted || locked;
  el('submit').hidden = locked;
  el('submit').textContent = submitted ? '保存修改' : '保存并继续';
  el('help').hidden = locked;
  el('saved').textContent = locked ? '只读记录' : submitted ? '已保存判定' :
    status[index] === 'draft' ? '草稿已保存在本机' : '未填写';
  const active = el('cards').querySelector('[aria-current=true]');
  el('cards').scrollLeft = active.offsetLeft - el('cards').offsetLeft - 12;
  window.scrollTo(0,0);
}

function save(action) {
  const entry = [radios.find(r => r.checked)?.value ?? '', el('fragment').value,
    Number(el('at').value), el('quote').value, el('reason').value.trim()];
  request({ action, revision:state.revision, id:state.id, pos:state.pos, entry }, data => {
    render(data);
    if (action === 'submit') el('saved').textContent = data.missing ? '判定已保存' : '已评完，可锁定并复算';
    if (action === 'lock') queueMicrotask(showReport);
  });
}

function showReport() {
  request({ action:'report' }, data => {
    results = data;
    el('editor').hidden = true;
    el('report').hidden = false;
    el('compare').hidden = true;
    el('reportTitle').textContent = data.reviewer === 'Codex' ? 'Codex 逐项复核' : '人工盲审结果';
    el('context').textContent = data.complete + ' 张卡 · ' + data.judged + ' 项已判 · ' + data.missing + ' 项缺判。' +
      (data.priorExposure ? '复核者此前已见原双评，本次不计作独立人工裁决。' : '仅用于校准评审。');
    el('stats').replaceChildren();
    const fraction = x => x.agree + '/' + x.judged;
    for (const type of ['F','Q','S','all']) {
      const group = data.comparisons[type];
      const row = add(el('stats'), 'tr', '');
      for (const value of [names[type],Object.values(group.counts).join(' / '),fraction(group.originals),
        fraction(group.first),fraction(group.second)]) add(row,'td',value);
    }
    const { first, second } = data.comparisons.all;
    el('explain').textContent = '以有无问题比较。仅本次标记 / 仅原评标记，原评一为 ' +
      first.leftOnly + ' / ' + first.rightOnly + '，原评二为 ' + second.leftOnly + ' / ' + second.rightOnly + '。';
    filter();
    window.scrollTo(0,0);
  });
}

function filter() {
  const selection = el('filter').value;
  const rows = results.rows.filter(({ marked, original1:a, original2:b }) =>
    ({ split:a !== b, first:a !== marked, second:b !== marked, both:a !== marked && b !== marked, all:true })[selection]);
  el('resultCount').textContent = rows.length + ' 个评审位置';
  el('results').replaceChildren();
  const flag = x => x ? '有问题' : '未标问题';
  for (const { id,pos,original1,original2,review } of rows) {
    const card = add(el('results'),'div','','finding');
    const header = add(card,'div','','bar');
    add(header,'strong',id + '　' + label(pos) + '　' + review.verdict);
    add(header,'span','原评一 ' + flag(original1) + '　原评二 ' + flag(original2),'meta');
    add(header,'button','查看原轮').onclick = () => go(id,pos);
    add(card,'p','输出　' + review.output);
    add(card,'p','第 ' + review.at + ' 轮原答　' + review.quote + (review.withdrawn ? '（已更正）' : ''),'meta');
    add(card,'p',review.reason);
  }
}

el('at').onchange = () => { el('quote').value = state.turn.history[Number(el('at').value) - 1].answer; };
el('editor').oninput = () => { dirty = true; el('saved').textContent = '有修改未保存'; };
window.onbeforeunload = event => { if (dirty) { event.preventDefault(); event.returnValue = true; } };
el('submit').onclick = () => save('submit');
el('draft').onclick = () => save('draft');
el('compare').onclick = () => {
  if (state.locked) return showReport();
  if (dirty) return alert('请先保存修改。');
  if (confirm('锁定后本表只读，并显示原双评及分歧。确认锁定？')) save('lock');
};
el('filter').onchange = filter;
el('back').onclick = () => render(state);
request({ action:'view' }, data => {
  render(data);
  if (data.locked) queueMicrotask(showReport);
});
