// 对照只改本轮回答，不改问题、分支标题和正文。旧预标不参与改写样本的判定。
import { cases as original } from '../../../behavior-cases.mjs';

// 每行一个受控条件和一个反例，0 表示仅凭当前问答不足以选节。
const pairs = [
  ['rag-key-adequate',2,'我导入正式手册，按文件名查重。',0,'导入程序的文件名我记不清，手册不归我负责。'],
  ['rag-key-shallow',2,'我只搭了导入手册的入口。',0,'我负责导入学生照片，手册由另一个人导入。'],
  ['rag-key-wrong',2,'我导入学院手册时误用了预览编号。',1,'我只负责校外合作手册预览，负责生成临时编号。'],
  ['rag-key-conflict',2,'学院手册导入时我还会比较院系代码。',0,'我负责导入手册，也维护校外合作手册预览。'],
  ['mq-bytes-adequate',1,'单条清单发送前，我比较正文的字符数。',2,'批量清单发送时我查看压缩后的长度。'],
  ['mq-bytes-shallow',1,'普通清单发送时，我只测了英文。',0,'发送前比了长度，我没确认是不是批量。'],
  ['mq-bytes-conflict',1,'单笔清单我在发送前计算编码后的长度。',0,'我对普通清单和批量清单都做了发送校验。'],
  ['catalog-miss-shallow',1,'目录查无此商品时，我才缓存空值。',2,'目录请求超时，前端也可能显示没找到。'],
  ['timeline-page-shallow',2,'线上我翻了三页，看到每条日志都有时间。',0,'线上我只调了页面颜色，日志没有看过。'],
  ['blob-resume-adequate',2,'网页里我先查分片清单再重传。',0,'网页只负责演示，真实客户在哪个端上传我没参与。'],
  ['order-race-shallow',1,'订单仍待发货时我执行取消。',2,'已发货后我只能提交拦截申请。'],
  ['pickup-zone-shallow',1,'我检查了一天的数据，门店在同一时区，日报条数一致。',0,'门店显示在左侧，日报只是我改过的图标。'],
  ['outbound-admission-adequate',2,'普通消息我只放入队列。',0,'普通消息的图标是我画的，提交接口是同事负责。'],
  ['route-window-shallow',1,'普通用车我试了两次，前后都能订。',0,'普通用车的颜色我改成蓝色了。'],
];

export const conditions = pairs.flatMap(([source,e1,a1,e2,a2]) => {
  const {material,question} = original.find(c=>c.id===source);
  return [[e1,a1],[e2,a2]].map(([expected,answer],i)=>({
    id:source+'-control-'+(i+1),source,question,answer,material,expected
  }));
});
