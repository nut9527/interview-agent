package cn.edu.whu.zhizhida.interview;

import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/** 只把标题和本轮问答里的限定语对齐。不按实现、数值或结论相似度挑选“支持”回答的正文。 */
final class InterviewBranchMatcher {
    record Match(int index, String cue) {}

    private static final Pattern UNCLEAR =
            Pattern.compile(
                    "不记得|记不清|想不起|不确定|不知道|说不出|答不上|不清楚|说不准|不归我|并非|(?<!是)不是|不属于|不涉及|不适用|不包括"
                            + "|没法判断|无法判断|不敢确定|(?:没(?:有)?|未(?:曾)?|不)(?:参与|负责|接手|做过|维护|接触|开发|实现|写过|处理过|了解)"
                            + "|(?:没(?:有)?|未(?:曾)?)(?:看|读)过[^，。]{0,28}(?:代码|实现|逻辑|文档|源码)"
                            + "|(?:^|[，。])除(?:了|去)|两种|两边都|二者|两者|都做过|都负责|对比|与其|(?<!我)还是|都一样"
                            + "|由别人|其他人|别人负责|同事负责|同事做的|他们负责|听说|不在我的");
    private static final Pattern CLAUSE = Pattern.compile("[。，,！？!?；;\\r\\n]");
    private static final Pattern TIME_INTRO =
            Pattern.compile("^(?:当时|以前|之前|最初|(?:上个|上一|这个|当前|老|旧|新)版本(?:里|中)?)[，,]\\s*");
    private static final Pattern TOPIC =
            Pattern.compile(
                    "(?:我(?:们)?(?:只)?(?:做|接|负责|维护|实现|开发|写|算|给|试过|测试过|测过)?(?:的|的是)?|在我写的|在|对于|说|有一次)?");
    private static final Set<String> COMMON =
            Set.of(
                    "普通", "一般", "常规", "标准", "默认", "实现", "操作", "处理", "用户", "系统", "接口", "规则", "查询",
                    "请求", "申请", "管理", "记录", "流程", "数据", "功能", "任务", "确认");

    private InterviewBranchMatcher() {}

    static Match match(List<String> titles, String answer, String question) {
        if (titles.size() < 2
                || titles.size() > 64
                || new HashSet<>(titles).size() != titles.size()
                || answer.isBlank()
                || titles.stream().anyMatch(t -> t.length() < 3 || t.length() > 24)
                || UNCLEAR.matcher(answer).find()) return null;
        // 仅首个分句可发起匹配。整段如另有明确分支，不能凭出现顺序替候选人选择。
        String statement = TIME_INTRO.matcher(answer).replaceFirst("");
        String subject = CLAUSE.split(statement, 2)[0];
        Match selected = null;
        for (int i = 0; i < titles.size(); i++) {
            String title = titles.get(i);
            if (answer.contains(title)) {
                if (selected != null || !subject.contains(title) || negated(subject, title))
                    return null;
                selected = new Match(i, title);
            }
        }
        for (int i = 0; i < titles.size(); i++) {
            if (selected != null && selected.index() == i) continue;
            String cue = cue(titles, i, subject);
            if (cue == null) continue;
            if (selected != null || negated(subject, cue)) return null;
            selected = new Match(i, cue);
        }
        if (selected != null) {
            // 后文另换话题时也不能只限缩到第一节。完整标题已在第一次遍历中核对。
            if (subject.length() < statement.length()) {
                String rest = statement.substring(subject.length() + 1).stripLeading();
                for (int i = 0; i < titles.size(); i++)
                    if (i != selected.index() && cue(titles, i, rest) != null) return null;
            }
            return selected;
        }

        // 回答只交代具体做法时，问题须能唯一定位对象，同时两边要有独立的共同上下文。
        if (question.isBlank()
                || UNCLEAR.matcher(question).find()
                || NOT_READ.matcher(subject).find()) return null;
        for (int i = 0; i < titles.size(); i++) {
            String title = titles.get(i);
            String cue = null;
            for (int n = title.length(); n >= 3; n--) {
                String key = title.substring(0, n);
                if (question.contains(key) && unique(titles, i, key)) {
                    cue = key;
                    break;
                }
            }
            // 问题可能把复合标题拆成动词和对象。必须有两项独立限定，其中至少一个不是其他节共有。
            String stem = title.replaceFirst("(?:实现|说明|规则|流程)$", "");
            if (cue == null && stem.length() == 4) {
                String first = stem.substring(0, 2), last = stem.substring(2);
                if (question.contains(first) && question.contains(last)) {
                    if (unique(titles, i, first)) cue = first;
                    else if (unique(titles, i, last)) cue = last;
                }
            }
            if (cue == null) continue;
            if (selected != null || negated(question, cue)) return null;
            selected = new Match(i, cue);
        }
        if (selected == null || !sharedContext(answer, question.replace(selected.cue(), " ")))
            return null;
        return selected;
    }

    private static boolean sharedContext(String answer, String question) {
        String found = null;
        for (int i = 0; i + 2 <= question.length(); i++) {
            String pair = question.substring(i, i + 2);
            if (!Character.isIdeographic(pair.charAt(0))
                    || !Character.isIdeographic(pair.charAt(1))
                    || COMMON.contains(pair)
                    || !answer.contains(pair)) continue;
            if (found != null && !found.equals(pair)) return true;
            found = pair;
        }
        return false;
    }

    // “没有看过某分支”否定经历，“从来没读过设备时间”仍然是在回答具体实现。
    private static final Pattern NOT_READ = Pattern.compile("(?:没(?:有)?|未(?:曾)?)(?:看|读)过");

    private static boolean negated(String text, String phrase) {
        int pos = text.indexOf(phrase);
        return pos > 0
                && ("非不没未无与和、或".indexOf(text.charAt(pos - 1)) >= 0
                        || NOT_READ.matcher(text.substring(0, pos)).find()
                        || text.substring(0, pos).matches(".*(?:没(?:有)?|不|未)做(?:的)?"));
    }

    private static boolean unique(List<String> titles, int index, String key) {
        for (int i = 0; i < titles.size(); i++)
            if (i != index && titles.get(i).contains(key)) return false;
        return true;
    }

    private static String cue(List<String> titles, int index, String subject) {
        String title = titles.get(index);
        // 标题两端的限定词同时出现，允许中间插入说明。只返回实际出现的连续文本。
        String first = title.substring(0, 2), last = title.substring(title.length() - 2);
        int startOfTitle = subject.indexOf(first);
        int endOfTitle = subject.indexOf(last, startOfTitle + 2);
        if (startOfTitle >= 0
                && startOfTitle <= 8
                && endOfTitle > startOfTitle
                && endOfTitle - startOfTitle <= 10
                && unique(titles, index, last)
                && !COMMON.contains(last)) return subject.substring(startOfTitle, endOfTitle + 2);
        // 复合名词中独有的中间词只能在明确的主题位置使用。
        for (int start = 2; start + 4 <= title.length(); start++) {
            String inner = title.substring(start, start + 2);
            if (subject.startsWith(inner)
                    && unique(titles, index, inner)
                    && !COMMON.contains(inner)) return inner;
        }
        // 允许省去前置修饰语和中间成分，末尾至少保留一个字，如“个人账户设置页”简称“账户页”。
        for (int start = 1; start + 3 < title.length(); start++) {
            String alias = title.substring(start, start + 2) + title.substring(title.length() - 1);
            int pos = subject.indexOf(alias);
            if (pos >= 0 && pos <= 16 && unique(titles, index, alias)) return alias;
        }
        for (int length = title.length() - 1; length >= 2; length--) {
            for (int left = length; left >= 0; left--) {
                if (length == 2 && left == 1) continue;
                String key =
                        title.substring(0, left) + title.substring(title.length() - length + left);
                int pos = subject.indexOf(key);
                if (pos < 0
                        || pos > (length >= 4 ? 24 : 16)
                        || COMMON.contains(key)
                        || !unique(titles, index, key)) continue;
                if (length == 3
                        && left == 0
                        && title.length() == 4
                        && unique(titles, index, last)
                        && !COMMON.contains(last)) return last;
                if (length == 2 && !topic(subject, pos, key, title)) continue;
                return key;
            }
        }
        return null;
    }

    private static boolean topic(String subject, int start, String key, String title) {
        String prefix = subject.substring(0, start);
        String suffix = subject.substring(start + key.length());
        if (TOPIC.matcher(prefix).matches()) return true;
        if (start == 1 && suffix.startsWith("的时候")) return true;
        if (!prefix.isEmpty() && "与和、或".indexOf(prefix.charAt(prefix.length() - 1)) >= 0)
            return true;
        if (start == 2 && suffix.startsWith("那次")) return true;
        if (prefix.endsWith("在") && (suffix.startsWith("里") || suffix.startsWith("中"))) return true;
        if (suffix.startsWith("了") && !prefix.endsWith("没")) return true;
        // 同一名词短语中同时出现标题的开头和结尾，不能仅凭“项目、系统”等单个通用词判断。
        return title.endsWith(key) && prefix.startsWith(title.substring(0, 2));
    }
}
