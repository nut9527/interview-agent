package cn.edu.whu.zhizhida.knowledge;

import java.text.Normalizer;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** 通用阅读资料能解释测量方法，但不能据此推断某个实例的数据。 */
final class PublicAnswerScope {
    private static final Pattern BOOK = Pattern.compile("《([^》]+)》");
    private static final Pattern EDITION =
            Pattern.compile("第[一二三四五六七八九十0-9]+版|(?<![a-z0-9_])v[0-9]+(?:[.][0-9]+)+");
    private static final Pattern DATE =
            Pattern.compile("\\d{4}年\\d{1,2}月\\d{1,2}日|\\d{4}-\\d{2}-\\d{2}");
    private static final Pattern METHOD =
            Pattern.compile("如何|怎么|怎样|什么命令|哪个命令|为什么|原理|哪些步骤|操作步骤|举例|哪几个|用什么|用哪种");
    private static final Pattern METRIC =
            Pattern.compile(
                    "百分之几|多少|几[台秒次回行核天条点分人批倍页]|几个(?!字)|多[高低快长大久]|比例|占比|哪个端口|监听端口|中位数|平均耗时|配置值|当前值|[数值量率]吗|设置为|分配了|上限是|占用量|吞吐量");
    private static final Pattern UNIT =
            Pattern.compile(
                    "(?:多少|几)(?:个)?(毫秒|纳秒|微秒|分钟|小时|秒|字节|[kmgt]i?b|ms|台|行|核|次|回|天|瓦|条|批|页|人|倍)");
    private static final Pattern METRIC_NAME =
            Pattern.compile(
                    "中位数|等待时间|总数|端口|延迟|耗时|间隔|超时|连接数|线程数|请求数|命中率|错误率|成功率|吞吐量|容量|预取|重试|重投|过期时间|循环次数|占比|比例");
    private static final Pattern SENTENCE = Pattern.compile("[。；;！!?？\\r\\n]+");
    private static final Pattern VALUE =
            Pattern.compile(
                    "(?<![a-z_0-9])\\d+(?:\\.\\d+)?(?![\\d年])|[一二三四五六七八九十百]+(?:个|台|秒|次|行|核)");
    private static final Pattern FIELD =
            Pattern.compile("(?:磁盘|内存|空间|存储|显存)占用量|(?:连接|请求|线程|事务|会话|任务|进程)编号");
    private static final Pattern SIZE =
            Pattern.compile(
                    "^(?:约|为|是|[:=]|约为)?\\d+(?:\\.\\d+)?\\h*(?:字节|[kmgt]i?b|bytes?)(?![a-z])");
    private static final Pattern NUMBER = Pattern.compile("^(?:分别)?(?:为|是|[:=])?[#a-z_-]*\\d+");
    private static final Pattern PERCENT =
            Pattern.compile("百分之(?:[一二三四五六七八九十百]+|\\d+)|\\d+(?:\\.\\d+)?\\h*%");
    private static final Pattern IDENTIFIER = Pattern.compile("[a-z][a-z0-9_-]{2,}");
    private final String book;
    private final String edition;
    private final String date;
    private final List<PublicSourceRanking.Term> identifiers;
    private final PublicEvidenceRequest request;
    private final String field;
    private final boolean numeric;
    private final String metric;
    private final Pattern amount;

    PublicAnswerScope(String query) {
        String q = compact(query);
        book = first(BOOK, q, 1);
        edition = first(EDITION, q, 0);
        date = first(DATE, q, 0);
        boolean method = METHOD.matcher(q).find();
        String unit = first(UNIT, q, 1);
        boolean measurement = !method && (!unit.isEmpty() || METRIC.matcher(q).find());
        request =
                new PublicEvidenceRequest(
                        q, date, method, measurement, !book.isEmpty() || !edition.isEmpty());
        field =
                !method && (measurement || q.contains("哪个") || q.contains("分别"))
                        ? first(FIELD, q, 0)
                        : "";
        numeric =
                !field.isEmpty()
                        || measurement
                                && (request.observed()
                                        || !book.isEmpty()
                                        || !edition.isEmpty()
                                        || !unit.isEmpty()
                                        || q.contains("百分之几"));
        metric = numeric ? (field.isEmpty() ? first(METRIC_NAME, q, 0) : field) : "";
        if (!unit.isEmpty()) amount = amount(unit);
        else if (q.contains("百分之几")) amount = PERCENT;
        else if (field.endsWith("占用量")) amount = SIZE;
        else if (field.endsWith("编号")) amount = NUMBER;
        else amount = VALUE;
        identifiers =
                numeric || request.observed()
                        ? IDENTIFIER
                                .matcher(
                                        Normalizer.normalize(query, Normalizer.Form.NFKC)
                                                .toLowerCase(Locale.ROOT)
                                                .split("[?？]", 2)[0])
                                .results()
                                .filter(m -> request.required(m.group()))
                                .map(m -> new PublicSourceRanking.Term(m.group()))
                                .toList()
                        : List.of();
    }

    private static Pattern amount(String unit) {
        String suffix =
                switch (unit) {
                    case "回", "次" -> "[回次]";
                    case "毫秒", "ms" -> "(?:毫秒|ms(?![a-z]))";
                    case "秒" -> "(?:秒|s(?![a-z]))";
                    case "字节" -> "(?:字节|bytes?|b(?![a-z]))";
                    default -> Pattern.quote(unit);
                };
        return Pattern.compile("(?<![a-z_0-9])(?:\\d+(?:\\.\\d+)?|[一二三四五六七八九十百]+)\\h*个?" + suffix);
    }

    boolean restricted() {
        return numeric
                || request.restricted()
                || !book.isEmpty()
                || !edition.isEmpty()
                || !date.isEmpty();
    }

    boolean accepts(String label, String text) {
        if (!restricted()) return true;
        String body = compact(text);
        String source = compact(label) + " " + body;
        if (!request.matchesTopic(source) || !source.contains(book) || !source.contains(date))
            return false;
        if (!edition.isEmpty()
                && EDITION.matcher(source).results().noneMatch(m -> m.group().equals(edition)))
            return false;
        if (!numeric && !request.observed()) return true;
        String original = Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
        String origin = Normalizer.normalize(label, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
        String heading = compact(label);
        // 日期、版次自身的数字不能充当所问的值。示例和未测量说明也不能作为实测值。
        // 同一段里出现数字并不够。指标、数值与量纲须在同一句中，示例不能借用下一句的实测语气。
        for (String sentence : SENTENCE.split(original)) {
            String normalized = compact(sentence);
            if (!normalized.contains(metric)) continue;
            if (!request.matchesRecord(heading, normalized, numeric)) continue;
            if (!normalized.contains(date)
                    && (DATE.matcher(normalized).find() || !heading.contains(date))) continue;
            // 实测值须能绑定全部指定对象。通用规格允许问题还提到故障环境或调用方。
            if (request.observed() || !field.isEmpty()) {
                if (!identifiers.stream().allMatch(t -> t.in(origin) || t.in(sentence))) continue;
            } else if (!identifiers.isEmpty()
                    && identifiers.stream().noneMatch(t -> t.in(origin) || t.in(sentence)))
                continue;
            if (!numeric) return true;
            String facts =
                    EDITION.matcher(DATE.matcher(sentence).replaceAll(""))
                            .replaceAll("")
                            .replaceAll("第\\s*[0-9.]+\\s*[章节页]|[图表]\\s*[0-9.]+", "");
            if (field.isEmpty() ? amount.matcher(facts).find() : hasFieldValue(facts)) return true;
        }
        return false;
    }

    // 字段名后的值不能从同一句另一栏借用，例如“连接编号不详，线程编号 7”。
    private boolean hasFieldValue(String facts) {
        for (String clause : compact(facts).split("[,、]")) {
            int start = clause.indexOf(field);
            if (start < 0) continue;
            String value = clause.substring(start + field.length());
            if (amount.matcher(value).find()) return true;
        }
        return false;
    }

    private static String compact(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC)
                .toLowerCase(Locale.ROOT)
                .replaceAll("\\s+", "");
    }

    private static String first(Pattern pattern, String text, int index) {
        var match = pattern.matcher(text);
        return match.find() ? match.group(index) : "";
    }
}
