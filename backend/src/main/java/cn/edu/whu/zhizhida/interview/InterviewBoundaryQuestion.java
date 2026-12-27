package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.interview.InterviewReviewRejected.Detail;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** 先确定要检查的业务结果，再引入未验证的输入。目标引文仅作内部核对，不展示给候选人。 */
public final class InterviewBoundaryQuestion {
    private static final Set<String> FIELDS = Set.of("goal", "subject", "predicate", "condition");
    private static final Pattern BRANCH =
            Pattern.compile("或|还是|要么|[?？;；。\\r\\n]|\\bor\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern LIST = Pattern.compile("[、，,！!]|以及|分别|还有|多少|如何|什么|是否|能否|会不会|并且");
    private static final Pattern CONCLUSION = Pattern.compile("因此|所以|从而|导致|结果是|最终为|最终只|后只剩|答案是");
    private static final Pattern AUXILIARY = Pattern.compile("^(?:仍然|仍|还|将|会|能够|能|可以|已经|已|被|成功)+");

    private InterviewBoundaryQuestion() {}

    public static void render(
            JsonNode result, JsonNode target, String resume, List<InterviewTurn> turns) {
        if (!"TEST_BOUNDARY".equals(target.path("mode").asString())
                || !"FOLLOW_UP".equals(result.at("/agentDecision/action").asString())) return;
        var plan = result.path("nextQuestion");
        if (!plan.isObject() || !plan.propertyNames().equals(FIELDS))
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_FIELDS,
                    "nextQuestion 只写 goal、subject、predicate、condition 四个字段。");
        String goal = phrase(plan, "goal", 100, Detail.BOUNDARY_GOAL);
        String subject = phrase(plan, "subject", 40, Detail.BOUNDARY_SUBJECT);
        String predicate = phrase(plan, "predicate", 60, Detail.BOUNDARY_PREDICATE);
        String condition = phrase(plan, "condition", 120, Detail.BOUNDARY_CONDITION);
        // 条件由服务端接上逗号。仅消除末尾一个中文句号，保留中间分句和结论校验。
        if (condition.endsWith("。")) {
            condition = condition.substring(0, condition.length() - 1);
            if (condition.isBlank() || !condition.equals(condition.strip()))
                throw InterviewReviewRejected.questionPlan(
                        Detail.BOUNDARY_CONDITION, "condition 必须是非空的情境短语。");
        }
        // PendingAnswer 的最后两条依次为当前问题与刚提交的回答。历史轮次和系统反馈不参与匹配。
        if ((resume == null || !resume.contains(goal))
                && turns.reversed().stream()
                        .limit(2)
                        .noneMatch(turn -> turn.content().contains(goal)))
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_GOAL, "goal 逐字摘自简历、本轮面试官问题或最新回答，不概括、不拼接。");
        if (condition.startsWith("假设")
                || condition.endsWith("，")
                || condition.endsWith(",")
                || BRANCH.matcher(condition).find())
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_CONDITION, "condition 只留一个具体情境，去掉备选分支、假设前缀和句末标点。");
        if (BRANCH.matcher(subject).find()
                || LIST.matcher(subject).find()
                || subject.contains("和")
                || subject.contains("与"))
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_SUBJECT, "subject 只留一个受影响对象的名词短语，不并列、不写问句。");
        if (BRANCH.matcher(predicate).find()
                || LIST.matcher(predicate).find()
                || predicate.endsWith("吗"))
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_PREDICATE, "predicate 只写一个能判断 goal 的谓语，不加疑问词，不追加第二问。");
        if (CONCLUSION.matcher(condition).find()
                || condition.equals(subject)
                || statesResult(condition, subject, predicate))
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_CONCLUSION, "condition 只写待判断步骤之前的输入和事件，去掉 subject 的推导结果。");
        ((ObjectNode) result)
                .put("nextQuestion", "假设" + condition + "，" + subject + "是否" + predicate + "？");
    }

    // 只检查同一对象的直接复述，另一方先执行同一动作可以是合法前提。语义等价仍由评测判断。
    private static boolean statesResult(String condition, String subject, String predicate) {
        String outcome = AUXILIARY.matcher(predicate).replaceFirst("");
        if (outcome.isEmpty())
            throw InterviewReviewRejected.questionPlan(
                    Detail.BOUNDARY_PREDICATE, "predicate 要给出具体业务行为或状态。");
        return Pattern.compile(
                        Pattern.quote(subject)
                                + "(?:已经|已|将|会|仍|能|被|成功|未|不|没有)*"
                                + Pattern.quote(outcome))
                .matcher(condition)
                .find();
    }

    private static String phrase(JsonNode plan, String key, int limit, Detail detail) {
        var value = plan.path(key);
        if (!value.isString()
                || value.asString().isBlank()
                || !value.asString().equals(value.asString().strip())
                || value.asString().length() > limit)
            throw InterviewReviewRejected.questionPlan(
                    detail, key + " 要求无首尾空格的非空短语，最多 " + limit + " 字。");
        return value.asString();
    }
}
