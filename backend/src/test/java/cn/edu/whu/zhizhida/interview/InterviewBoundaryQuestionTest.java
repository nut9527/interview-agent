package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertThrows;

import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewBoundaryQuestionTest {
    private static final String GOAL = "源表中符合条件的记录都能进归档表";
    private static final String RESUME = "负责把已结算的流水按批归档，目标是" + GOAL + "。";
    private static final List<InterviewTurn> TURNS =
            List.of(
                    new InterviewTurn("interviewer", "每天结算多少次？"),
                    new InterviewTurn("user", "每天一次。"),
                    new InterviewTurn("system", "即时反馈：已说明频次。"),
                    new InterviewTurn("interviewer", "归档任务分批跑时怎么记录下一次的查询起点？"),
                    new InterviewTurn("user", "每批取一百条，下次查严格大于这个时间的流水。"));
    private final JsonMapper json = new JsonMapper();
    private final ObjectNode target = json.createObjectNode().put("mode", "TEST_BOUNDARY");

    private ObjectNode result(String goal, String condition, String subject, String predicate) {
        var result = json.createObjectNode();
        result.putObject("agentDecision").put("action", "FOLLOW_UP");
        result.putObject("nextQuestion")
                .put("goal", goal)
                .put("subject", subject)
                .put("predicate", predicate)
                .put("condition", condition);
        return result;
    }

    @Test
    void checksOneUnseenRecordWithoutPuttingItsDestinationInThePremise() {
        var result = result(GOAL, "同一秒有101条流水，第一批取到其中100条", "剩余那条流水", "会被下一批查到");
        InterviewBoundaryQuestion.render(result, target, RESUME, TURNS);
        assertThat(result.path("nextQuestion").asString())
                .isEqualTo("假设同一秒有101条流水，第一批取到其中100条，剩余那条流水是否会被下一批查到？");
        assertThat(result.at("/agentDecision/action").asString()).isEqualTo("FOLLOW_UP");
    }

    @Test
    void checksDeliveryOfTheSameEventAndAllowsTheOtherPartyToHaveReceivedIt() {
        var result = result("两个系统各处理一份", "两个消费者都在线，看板已收到同一条签收事件并正常确认", "核算系统", "还能收到同一条签收事件");
        InterviewBoundaryQuestion.render(result, target, "业务要求两个系统各处理一份。", TURNS);
        assertThat(result.path("nextQuestion").asString())
                .isEqualTo("假设两个消费者都在线，看板已收到同一条签收事件并正常确认，核算系统是否还能收到同一条签收事件？");
    }

    @ParameterizedTest
    @CsvSource({"下一次的查询起点", "下次查严格大于这个时间的流水"})
    void permitsCurrentQuestionOrAnswerWhenThereIsNoResume(String goal) {
        var result = result(goal, "同一秒有101条流水", "这批流水", "都能归档");
        InterviewBoundaryQuestion.render(result, target, null, TURNS);
        assertThat(result.path("nextQuestion").isString()).isTrue();
    }

    @ParameterizedTest
    @CsvSource({"每天一次", "已说明频次", "每天结算多少次", "不得遗漏任何有效记录", "源表中符合条件的记录每批取一百条"})
    void rejectsPastTurnsFeedbackParaphrasesAndSplicedGoals(String goal) {
        var result = result(goal, "同一秒有101条流水", "这批流水", "都能归档");
        assertThatThrownBy(() -> InterviewBoundaryQuestion.render(result, target, RESUME, TURNS))
                .isInstanceOfSatisfying(
                        InterviewReviewRejected.class,
                        error ->
                                assertThat(error.repairFeedback())
                                        .contains("goal")
                                        .doesNotContain(goal));
    }

    @ParameterizedTest
    @CsvSource({
        "已到账。下一批出错。,物流跟踪,能收到通知,condition",
        "发生错误；服务不可用。,物流跟踪,能收到通知,condition",
        "第一次写入中断，订单已经完成支付。,订单,还能完成支付,condition",
        "消息发送失败或确认超时,物流跟踪,能收到通知,condition",
        "旧事件最后写入,数据库状态和页面展示,一致,subject",
        "队列持续非空,普通任务、紧急任务,能执行,subject",
        "两路召回去重后只剩两段,不同段落,达到三段,condition",
        "同一秒有三条流水，剩余一条落在下一批,剩余一条,会落在下一批,condition",
        "第一次写入中断，订单已经完成支付,订单,还能完成支付,condition",
        "网关同时放行，订单请求数为900,订单请求数,为900,condition",
        "请求丢失,下游处理,能完成并且通知上游,predicate",
        "请求丢失,下游处理,是否能完成,predicate",
        "发生超时？如何处理,订单,会取消,condition"
    })
    void rejectsBranchesMultipleOutcomesAndRepeatedResults(
            String condition, String subject, String predicate, String field) {
        var result = result(GOAL, condition, subject, predicate);
        assertThatThrownBy(() -> InterviewBoundaryQuestion.render(result, target, RESUME, TURNS))
                .isInstanceOfSatisfying(
                        InterviewReviewRejected.class,
                        error ->
                                assertThat(error.repairFeedback())
                                        .contains("nextQuestion", field)
                                        .doesNotContain(condition));
        assertThat(result.path("nextQuestion").isObject()).isTrue();
    }

    @Test
    void aFullStopAloneIsNotATestCondition() {
        var result = result(GOAL, "。", "这批流水", "都能归档");
        assertThatThrownBy(() -> InterviewBoundaryQuestion.render(result, target, RESUME, TURNS))
                .isInstanceOfSatisfying(
                        InterviewReviewRejected.class,
                        error ->
                                assertThat(error.repairFeedback())
                                        .contains("nextQuestion", "condition"));
    }

    @Test
    void trailingFullStopIsNotASecondScenario() {
        var result = result(GOAL, "同一秒有101条流水。", "这批流水", "都能归档");
        InterviewBoundaryQuestion.render(result, target, RESUME, TURNS);
        assertThat(result.path("nextQuestion").asString()).isEqualTo("假设同一秒有101条流水，这批流水是否都能归档？");
    }

    @Test
    void malformedPlanCannotFallBackToFreeText() {
        var result = result(GOAL, "同一秒有101条流水", "这批流水", "都能归档");
        var plan = (ObjectNode) result.path("nextQuestion");
        plan.put("answer", "不可提前提供");
        assertThatThrownBy(() -> InterviewBoundaryQuestion.render(result, target, RESUME, TURNS))
                .isInstanceOf(InterviewReviewRejected.class);
        plan.remove("answer");
        plan.putNull("predicate");
        assertThatThrownBy(() -> InterviewBoundaryQuestion.render(result, target, RESUME, TURNS))
                .isInstanceOf(InterviewReviewRejected.class);
        result.put("nextQuestion", "为什么？");
        assertThatThrownBy(() -> InterviewBoundaryQuestion.render(result, target, RESUME, TURNS))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    // 对应行为实验 m4-main-2 与 m3-main-3 的业务背景。失败原文未存，下面两种错误均为合成。
    @Test
    void boundaryRepairPreservesTheGoalAndChecksTheCorrectedPlanAgain() {
        var plan = result("运行满三十秒", "任务已入队四十秒或已开始运行", "告警", "触发");
        String resume = "任务运行满三十秒时告警。";
        var rejected =
                assertThrows(
                        InterviewReviewRejected.class,
                        () -> InterviewBoundaryQuestion.render(plan, target, resume, TURNS));
        assertThat(rejected.fieldPath()).isEqualTo("nextQuestion");
        assertThat(rejected.detailCode()).isEqualTo("BOUNDARY_CONDITION");
        assertThat(rejected.repairFeedback())
                .contains("condition", "备选分支", "FOLLOW_UP", "TEST_BOUNDARY", "ADVANCE")
                .doesNotContain("四十秒", "运行满三十秒");
        assertThrows(
                InterviewReviewRejected.class,
                () -> InterviewBoundaryQuestion.render(plan, target, resume, TURNS));

        ((ObjectNode) plan.path("nextQuestion")).put("condition", "任务入队四十秒，实际只运行十秒");
        InterviewBoundaryQuestion.render(plan, target, resume, TURNS);
        assertThat(plan.path("nextQuestion").asString()).isEqualTo("假设任务入队四十秒，实际只运行十秒，告警是否触发？");
    }

    @Test
    void switchingFromBoundaryProbeToAdvanceNeedsAStringAndStillRejectsTwoQuestions() {
        var result = result("消息大小", "含多字节字符", "代理", "能接受该消息");
        String invalid = "消息正文大小怎么测？为什么？";
        result.put("nextQuestion", invalid);
        var rejected =
                assertThrows(
                        InterviewReviewRejected.class,
                        () -> InterviewBoundaryQuestion.render(result, target, null, TURNS));
        assertThat(rejected.detailCode()).isEqualTo("BOUNDARY_FIELDS");
        assertThat(rejected.repairFeedback())
                .contains("仅 FOLLOW_UP", "TEST_BOUNDARY", "ADVANCE", "问句字符串")
                .doesNotContain(invalid);
        ((ObjectNode) result.path("agentDecision")).put("action", "ADVANCE");
        InterviewBoundaryQuestion.render(result, target, null, TURNS);
        var punctuation =
                assertThrows(
                        InterviewReviewRejected.class,
                        () ->
                                InterviewClaimBinding.validateQuestion(
                                        result.path("nextQuestion").asString()));
        assertThat(punctuation.detailCode()).isEqualTo("QUESTION_PUNCTUATION");
        assertThat(punctuation.repairFeedback())
                .contains("仅末尾写一个问号", "followUpTarget")
                .doesNotContain(invalid, "TEST_BOUNDARY", "predicate");
        InterviewClaimBinding.validateQuestion("你用什么记录确认发送失败？");
    }

    @Test
    void doesNotChangeOtherRoutesOrAnOrdinaryQuestion() {
        var result = result(GOAL, "任意", "任意", "任意").put("nextQuestion", "当时用了哪个规则？");
        for (String mode : List.of("FIND_FACT", "RECONCILE", "ASK_PRACTICE"))
            InterviewBoundaryQuestion.render(
                    result, json.createObjectNode().put("mode", mode), null, List.of());
        ((ObjectNode) result.path("agentDecision")).put("action", "ADVANCE");
        InterviewBoundaryQuestion.render(result, target, null, List.of());
        assertThat(result.path("nextQuestion").asString()).isEqualTo("当时用了哪个规则？");
    }
}
