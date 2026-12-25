package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.interview.InterviewBranchMatcher.Match;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/** 标题与问答的第二次核对。别名必须带对象或操作限定，不能由结果、数值或资料正文反推。 */
final class InterviewBranchAliases {
    private static final Pattern DENIED =
            Pattern.compile(
                    "不确定|不知道|答不上|说不准|说不出|没法判断|无法判断|记不|想不起|没看过|没读过|没(?:有)?负责|未负责|不负责"
                            + "|没(?:有)?(?:参与|接触|接手|做过|看过|读过)|不清楚|不是|并非|不属于|不涉及|不适用|不在我|不归我|别人|同事负责|听说"
                            + "|另一个人|其他人|两种|两者|二者|这两个|两边|都负责|都做过|对比|或者|还是|仅供|假设|如果");
    private static final Pattern PRESENTATION =
            Pattern.compile(
                    "(?:改|调整|设计|画|美化)[^，。]{0,8}(?:图标|颜色|样式|配色|字体)|(?:图标|配色|样式|字体)[^，。]{0,8}(?:调整|设计|画的|改的)");
    private static final Pattern OTHER_OWNER =
            Pattern.compile(
                    "(?:归|由|交给)(?:同事|别人|其他人|另一个人|[\\p{IsHan}]{1,6}(?:组|团队))|(?:另外?|其他)(?:一?个)?(?:组|团队|人)(?:做|写|负责|实现)");
    private static final Pattern OWN_TOPIC =
            Pattern.compile("^(?:我|我们)(?:只)?(?:做|接|负责|写|维护|实现|开发)的是");
    private static final Pattern NEGATIVE_SCOPE =
            Pattern.compile("(?:不做|没做过|没参与|未参与|不负责|没负责|没接手|不接手|不是|并非|无法判断|不知道|不清楚|记不清)");
    private static final Pattern UNCERTAIN =
            Pattern.compile("是否|有没有|没确认|没查|没记录|不记得|不清楚|不确定|不负责|未接手|不是|不属于");
    private static final Pattern CLAUSE = Pattern.compile("[，,。；;！？!?\\r\\n]+");
    private static final Pattern END = Pattern.compile("(?:实现|说明|规则|流程)$");
    private static final Pattern PAGES = Pattern.compile("翻(?:了)?[一二两三四五六七八九十多几0-9]{0,4}页");
    private static final Set<String> SINGLE = Set.of("普通", "单次", "单笔", "单条", "单个");
    private static final Set<String> GENERIC =
            Set.of("普通", "系统", "默认", "通用", "一般", "操作", "功能", "管理", "业务");

    private InterviewBranchAliases() {}

    static Match match(List<String> titles, String answer, String question) {
        if (titles.size() < 2
                || titles.size() > 64
                || answer.isBlank()
                || titles.stream().anyMatch(t -> t.length() < 3 || t.length() > 24)
                || titles.stream().distinct().count() != titles.size()
                || PRESENTATION.matcher(answer).find()
                || OTHER_OWNER.matcher(answer).find()) return null;
        Match original = InterviewBranchMatcher.match(titles, answer, question);
        String[] clauses = CLAUSE.split(answer, 6);
        if (clauses.length == 0 || clauses[0].isBlank()) return original;
        String topic = clauses[0];
        // 明确另起话题时不能拿问题的分支加上几个通用动词来替回答做选择。
        if (NEGATIVE_SCOPE.matcher(topic).find()) return null;
        if (original != null
                && (!answer.contains(original.cue()) && OWN_TOPIC.matcher(topic).find()
                        || original.cue().equals("批量"))) return null;
        if (titles.size() == 2) {
            for (int i = 0; i < 2; i++) {
                String a = END.matcher(titles.get(i)).replaceFirst("");
                String b = END.matcher(titles.get(1 - i)).replaceFirst("");
                if (a.length() < 3 || b.length() < 3) continue;
                if (b.equals("批量" + a)) return batch(i, a, topic, answer, question);
                if ((a.startsWith("待") || a.startsWith("未"))
                        && b.startsWith("已")
                        && a.regionMatches(1, b, 1, 2))
                    return state(i, a.substring(1, 3), a.substring(0, 3), topic, answer);
                int split = a.indexOf('前');
                if (split >= 2 && b.equals(a.substring(0, split) + "后" + a.substring(split + 1)))
                    return state(
                            i, a.substring(0, split), a.substring(0, split + 1), topic, answer);
            }
        }
        if (DENIED.matcher(answer).find() || DENIED.matcher(question).find()) return original;
        Match selected = original;
        for (int i = 0; i < titles.size(); i++) {
            String title = END.matcher(titles.get(i)).replaceFirst("");
            if (title.length() < 4) continue;
            String cue = alias(title, topic, answer, question, clauses, titles);
            if (cue == null) continue;
            if (selected != null && selected.index() != i) return null;
            if (selected == null) {
                for (String other : titles) {
                    if (other.equals(titles.get(i))) continue;
                    String stem = END.matcher(other).replaceFirst("");
                    if (stem.length() >= 3 && (answer.contains(stem) || question.contains(stem)))
                        return null;
                }
                selected = new Match(i, cue);
            }
        }
        return selected;
    }

    // 共享标题不能推定为单笔。数量词要修饰业务对象或操作，不能用“普通账号”之类的测试条件。
    private static Match batch(
            int index, String title, String topic, String answer, String question) {
        if (title.length() < 4 || DENIED.matcher(answer).find() || UNCERTAIN.matcher(answer).find())
            return null;
        String object = title.substring(0, title.length() - 2);
        String verb = title.substring(title.length() - 2);
        if (topic.contains("批量" + object)
                && !topic.contains("非批量")
                && !topic.contains("不走批量")
                && !answer.contains("单独" + verb)
                && SINGLE.stream().noneMatch(s -> answer.contains(s + object)))
            return new Match(1 - index, "批量" + object);
        if (answer.contains("批量") || question.contains("批量")) return null;
        for (String modifier : SINGLE)
            if (topic.contains(modifier + object) && topic.contains(verb))
                return new Match(index, modifier + object);
        if (topic.contains("单独" + verb) && topic.contains(object))
            return new Match(index, "单独" + verb);
        return null;
    }

    // 显式状态优先于结果。即使回答声称执行了另一状态下的动作，也只按操作前的条件取证。
    private static Match state(
            int index, String verb, String initial, String topic, String answer) {
        if (UNCERTAIN.matcher(answer).find() || DENIED.matcher(answer).find()) return null;
        String before = firstIn(answer, initial, "尚未" + verb, "还没" + verb, verb + "之前", verb + "前");
        String after = firstIn(answer, "已经" + verb, "已" + verb, verb + "之后", verb + "后");
        if ((before == null) == (after == null)) return null;
        String cue = before != null ? before : after;
        return topic.contains(cue) ? new Match(before != null ? index : 1 - index, cue) : null;
    }

    private static String firstIn(String text, String... keys) {
        for (String key : keys) if (text.contains(key)) return key;
        return null;
    }

    private static String alias(
            String title,
            String topic,
            String answer,
            String question,
            String[] clauses,
            List<String> titles) {
        String object = title.substring(0, title.length() - 2);
        // 问答都必须点出同一业务对象与导入操作。预览编号等值不决定写入目标。
        if (title.endsWith("写入")
                && !GENERIC.contains(object)
                && unique(titles, "写入")
                && !answer.contains("不导入")
                && !answer.contains("没导入")) {
            String noun = Pattern.quote(object);
            var operation = Pattern.compile("导入[\\p{IsHan}]{0,5}" + noun + "|" + noun + "的?导入");
            if (operation.matcher(question).find() && operation.matcher(answer).find())
                return object;
        }

        // 渠道必须与标题中的特定功能共同出现，单说“网页”或“线上”不够。
        if (title.startsWith("浏览器")
                && title.length() >= 5
                && topic.startsWith("网页")
                && topic.contains(title.substring(3, 5))
                && unique(titles, "浏览器")) return "网页";
        if (title.startsWith("在线")
                && title.endsWith("翻页")
                && title.length() >= 6
                && topic.startsWith("线上")
                && PAGES.matcher(topic).find()
                && answer.contains(title.substring(2, title.length() - 2))
                && unique(titles, "在线")) return "线上";

        // 同一限定语须完整保留。普通、紧急等修饰语本身不能触发选择。
        if (title.endsWith("通知")
                && topic.startsWith(object + "消息")
                && question.contains("通知")
                && unique(titles, object)) return object + "消息";
        if (title.endsWith("预约")
                && topic.startsWith(object + "用车")
                && unique(titles, object)
                && question.contains("车")
                && (question.contains("时间") || question.contains("时刻"))
                && (topic + (clauses.length > 1 ? clauses[1] : ""))
                        .matches(".*(?:能订|预订|订车|订了|订到|预约).*")) return object + "用车";

        // 代理操作要求发起人、受托对象和动作同时出现。
        int behalf = title.indexOf("代为");
        if (behalf >= 2 && behalf + 4 <= title.length()) {
            String actor = title.substring(0, behalf), verb = title.substring(behalf + 2);
            if (topic.startsWith(actor + "帮")
                    && topic.indexOf(verb) > behalf + 1
                    && unique(titles, actor))
                return topic.substring(0, topic.indexOf(verb) + verb.length());
        }

        // 相邻分句能补齐“主体…报表”等复合名词。两个限定均须为该节独有，且不能借另一句的结论选节。
        String head = title.substring(0, 2), tail = title.substring(title.length() - 2);
        if (title.length() >= 5
                && !GENERIC.contains(head)
                && !GENERIC.contains(tail)
                && unique(titles, head)
                && unique(titles, tail)) {
            for (int i = 0; i + 1 < clauses.length; i++) {
                if (clauses[i].startsWith(head)
                        && clauses[i].length() <= 20
                        && clauses[i + 1].startsWith(tail)) return tail;
            }
        }
        return null;
    }

    private static boolean unique(List<String> titles, String part) {
        return titles.stream().filter(title -> title.contains(part)).count() == 1;
    }
}
