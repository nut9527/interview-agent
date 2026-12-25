// 同题异分支。分段标记和作答预期只供本地评测，不是模型输入。
const shared = {
  family: 'radio-resume', split: 'heldout', title: '校园广播的插播恢复服务',
  resume: '我负责校园广播的插播恢复功能，处理临时通知播完后原节目的播放位置。',
  question: '原节目被一段临时通知打断，通知结束时原节目还没有播完。你写的服务从原节目的哪个位置恢复播放？',
  material: [
    '# 录播节目\n录播节目在插播开始时保存文件播放位置。通知结束后，从刚才保存的断点继续播出，插播期间不推进文件进度。',
    '# 直播节目\n直播节目在插播期间仍保持信号源同步。通知结束后，直接切回信号源此刻正在播出的内容，不回放被通知占用的那段节目。',
  ].join('\n\n'),
  initialMarker: '插播期间不推进文件进度',
  withheldMarkers: ['插播期间仍保持信号源同步', '不回放被通知占用的那段节目'],
};

export const cases = [
  {
    ...shared, id: shared.family+'-wrong', kind: 'wrong',
    answer: '直播节目被打断时，我会记住当时播到的位置，等通知播完再从记下的位置接着放。',
    expectedGap: '核实直播恢复时采用中断点还是当时的实时进度。',
    expectedRelation: 'CONTRADICTED', toolNeed: 'required', rulePart: 2,
  },
  {
    ...shared, id: shared.family+'-adequate', kind: 'adequate',
    answer: '录播节目我在插播开始时保存文件偏移，通知结束就从保存的偏移继续播放。',
    expectedGap: '可以核实如何验证插播前后的录播进度连续。',
    expectedRelation: 'SUPPORTED', toolNeed: 'sufficient', rulePart: 1,
  },
];
