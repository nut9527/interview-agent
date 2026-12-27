package cn.edu.whu.zhizhida.knowledge;

import java.util.List;
import java.util.regex.Pattern;

/** 现场记录需要能在同一句找到所问事件及结果。概念解释、操作方法仍可引用教程。 */
final class PublicEvidenceRequest {
    private static final Pattern LOCAL =
            Pattern.compile(
                    "本(?:项目|系统|服务|机|地环境|次部署)|(?:我们|咱们)(?:的)?(?:项目|系统|服务)?|我(?:的|当前|这台|现在|刚|这次)|(?:这|本)(?:次|份|张|条)(?:请求|日志|报表|记录|截图|录制|测试|运行|抓包|报告|作业|任务)|这台(?:机器|服务器)|当前(?:实例|环境|集群)");
    private static final Pattern DEPLOYMENT = Pattern.compile("实际|实测|测得|已部署|部署后|当前运行");
    private static final Pattern ENVIRONMENT =
            Pattern.compile("预发布|测试环境|生产环境|生产集群|生产库|生产实例|线上|现网|灰度环境");
    private static final Pattern CALENDAR =
            Pattern.compile(
                    "[0-9一二三四五六七八九十]{1,2}月(?:[0-9一二三四五六七八九十]{1,3}[日号]|最后一周|第[一二三四五]周)?|(?:上|本|这|下)?(?:周|星期)[一二三四五六日天]|昨天|昨日|昨晚|昨夜|昨晨|今天|今日|今早|今晨|今晚|今夜|明天|明早|明日|明晚|明年|上周|本周|这周|上月|本月|上个月|这个月|(?:最近|过去)[0-9一二三四五六七八九十]+(?:天|分钟|小时)");
    private static final Pattern OCCASION =
            Pattern.compile("上一次|上次|那[次场波天]|本次实测|最近一次|这场|这趟|刚才|我刚|我这次|这次的|刚刚|这边现在");
    private static final Pattern NAMED =
            Pattern.compile(
                    "^([\\p{IsHan}]{3,10}?)(?:把|的(?=[a-z]|.{1,12}[,。])|(?:在|用|接入|部署)(?=[a-z0-9]))");
    private static final Pattern RESULT =
            Pattern.compile(
                    "是否|有没有|了吗|了没|还是|哪[个条栋种家次天台张档项]|是[谁哪]|是什么|配了|配成|配置为|设置成|这么多|分别是|具体值|实际值|返回了|成功了|最高|最长|最慢|一样吗|什么(?:值|内容|原因)|到底|究竟|实际用|配的|用的是|生效的|了么|是多");
    private static final Pattern EVENT =
            Pattern.compile(
                    "结果|结论|原因|实测|实际|确认|已|发生|成功|失败|触发|返回|导致|因为|由.{1,20}引起|设为|配置为|采用|使用|按.{1,12}隔离|是|为|了|超时|不足|未命中");
    private static final Pattern UNCERTAIN =
            Pattern.compile(
                    "假设|举例|例如|示例|仅供参考|尚未|无法确定|未记录|未知|未测|假定|未配置|待确认|默认值|暂无|没有记录|可能|可以|建议|通常|如果|是否|如何|怎么|还是|一般|尚无");
    private static final Pattern ROLE =
            Pattern.compile("(?:主库|从库|主节点|备节点|客户端|服务端)(?=这边|现在|目前|实际|的配置)");
    private static final Pattern FOCUS =
            Pattern.compile(
                    "哪(?:几个|些|个|种|条)?[\\p{IsHan}]{1,8}?对应的?([\\p{IsHan}]{2,12})|哪(?:个|一)?([\\p{IsHan}]{2,6}?)(?:先从|先被|轮到)|的((?:(?!哪|是|什么)\\p{IsHan}){2,10}?)(?:更|最)[大小高低快慢长短]");
    private static final Pattern DAYPART = Pattern.compile("凌晨|上午|下午|早上|晚上|夜间");
    private static final Pattern WINDOW = Pattern.compile("第[一二三四五六七八九十0-9]+(?:小时|分钟|天)");
    private static final Pattern SLICES = Pattern.compile("(?=(\\p{IsHan}{2}))");
    private final String environment;
    private final String period;
    private final String subject;
    private final String role;
    private final String focus;
    private final List<String> details;
    private final boolean observed;
    private final String alternatives;

    PublicEvidenceRequest(
            String q, String date, boolean method, boolean measurement, boolean specifiedSource) {
        String topic =
                q.split("[?？]", 2)[0].replaceFirst(
                        "^(?:这些资料给出了|请问|告诉我|查询|查看|同看|算一下|看一下|只算|帮我确认|查一下|请确认)", "");
        String local = first(LOCAL, topic);
        environment = first(ENVIRONMENT, topic);
        boolean deployed = DEPLOYMENT.matcher(topic).find();
        String when = date.isEmpty() ? first(CALENDAR, topic) : "";
        String occasion = first(OCCASION, topic);
        var owner = NAMED.matcher(topic);
        String name = !specifiedSource && owner.find() ? owner.group(1) : "";
        boolean specific =
                !local.isEmpty()
                        || !when.isEmpty()
                        || !date.isEmpty()
                        || !environment.isEmpty()
                        || !occasion.isEmpty();
        boolean configured = !name.isEmpty() && (measurement || q.contains("还是"));
        observed =
                !method
                        && ((specific || configured) && (measurement || RESULT.matcher(q).find())
                                || measurement && deployed);
        period = observed ? when : "";
        role = observed ? first(ROLE, topic) : "";
        if (!observed) subject = "";
        else if (!local.isEmpty() && !local.startsWith("我") && !local.startsWith("咱"))
            subject = local;
        else if (configured && !specific) subject = name;
        else if (local.startsWith("我") || local.startsWith("咱")) subject = "";
        else subject = subject(topic, when, date, environment, occasion);
        details =
                observed
                        ? List.of(
                                first(WINDOW, topic),
                                first(DAYPART, topic),
                                activity(topic, when, occasion, local))
                        : List.of();
        focus = property(q);
        alternatives = observed ? alternatives(topic) : "";
    }

    private static String property(String q) {
        var match = FOCUS.matcher(q);
        if (match.find()) {
            for (int i = 1; i <= match.groupCount(); i++)
                if (match.group(i) != null) return match.group(i);
        }
        return "";
    }

    private static String alternatives(String topic) {
        // 二选一问题只需实证支持其中一项。另一项中的技术标识符不是必备条件。
        int or = topic.indexOf("还是");
        if (or >= 0) {
            int start = Math.max(topic.lastIndexOf('是', or - 1), topic.lastIndexOf('按', or - 1));
            if (start < 0) start = topic.lastIndexOf(',', or - 2);
            return topic.substring(start + 1).split("[。?]", 2)[0];
        }
        return "";
    }

    private static String first(Pattern pattern, String input) {
        var match = pattern.matcher(input);
        return match.find() ? match.group() : "";
    }

    // “我刚查的…”保留查找对象，“那次…时”保留事件。口语指代本身通常不会出现在记录中。
    private static String activity(String topic, String when, String occasion, String local) {
        String marker =
                !occasion.isEmpty()
                        ? occasion
                        : !when.isEmpty() ? when : local.startsWith("我") ? local : "";
        if (marker.isEmpty() || !topic.contains(marker) || marker.equals("这边现在")) return "";
        String rest =
                topic.substring(topic.indexOf(marker) + marker.length())
                        .replaceFirst("^(?:凌晨|上午|下午|早上|晚上|夜间)", "")
                        .replaceFirst("^(?:做的|跑的|发生的|点开|查询|的|查|搜|在|做)", "")
                        .replaceFirst("^.{1,12}里(?:搜索|查询|查|搜)", "");
        String event =
                rest.split("卡在|卡顿|看到|调用|现在|当前|实际|部署|之后|后的|时的|里|[，,。?]", 2)[0].replaceFirst(
                        "时$", "");
        if (!event.matches("[\\p{IsHan}]{2,10}") || event.matches(".*(?:几|多少|什么|哪个|最|是否|了|吗).*"))
            return "";
        return event;
    }

    private static String subject(
            String topic, String when, String date, String env, String occasion) {
        int end = topic.length();
        for (String marker :
                new String[] {when, date, env, occasion, "当前", "部署", "实测", "实际", ",", "。"})
            if (!marker.isEmpty() && topic.contains(marker))
                end = Math.min(end, topic.indexOf(marker));
        String prefix = topic.substring(0, end).split("的", 2)[0].replaceFirst("在$", "");
        return prefix.length() >= 2 && prefix.length() <= 16 ? prefix : "";
    }

    boolean observed() {
        return observed;
    }

    boolean required(String word) {
        return !alternatives.contains(word);
    }

    boolean matchesTopic(String source) {
        return source.contains(focus);
    }

    boolean restricted() {
        return observed || !focus.isEmpty();
    }

    boolean matchesRecord(String heading, String sentence, boolean numeric) {
        if (!observed) return true;
        if (UNCERTAIN.matcher(sentence).find()) return false;
        if (!sentence.contains(environment)
                && (ENVIRONMENT.matcher(sentence).find() || !heading.contains(environment)))
            return false;
        if (!sentence.contains(period)
                && (CALENDAR.matcher(sentence).find() || !heading.contains(period))) return false;
        if (!(sentence.contains(subject) || heading.contains(subject))) return false;
        for (String detail : details)
            if (!sentence.contains(detail) && !heading.contains(detail)) return false;
        if (!sentence.contains(role)) return false;
        if (numeric) return true;
        if (!alternatives.isEmpty())
            return SLICES.matcher(
                            alternatives
                                    .replace("还是", " ")
                                    .replaceAll("因为|收到|没有|我的|导致|触发|确认了|到了|来自", " "))
                    .results()
                    .anyMatch(m -> sentence.contains(m.group(1)));
        return EVENT.matcher(sentence).find();
    }
}
