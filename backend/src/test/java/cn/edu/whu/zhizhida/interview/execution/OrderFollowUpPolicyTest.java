package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Finding;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Side;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class OrderFollowUpPolicyTest {
    private static final String WRITE = "去重记录和订单更新在同一个数据库事务内。";
    private static final String AFTER = "当前生产是事务提交后才发送 ACK。";
    private static final String BEFORE = "现在收到订单消息就发送 ACK，然后才写库。";
    private static final String RECOVERY = "重投时通过消息 ID 查已提交的去重记录，跳过更新并再次 ACK。";
    private final JsonMapper json = new JsonMapper();

    @Test
    void everyFixedQuestionFitsTheConcurrencyRoutingGuard() {
        var routing = new InterviewAgentPolicy();
        for (var objective : OrderFollowUpPolicy.Objective.values())
            routing.validateQuestion("concurrency", objective.question());
    }

    @Test
    void selectedOrderDocumentsDoNotRedirectAnUnrelatedOpeningQuestion() {
        var left = new Side("a", 1, "a", "收到订单立即 ACK", "普通消费");
        var right = new Side("b", 1, "b", "事务提交后才发送 ACK", "普通消费");
        var conflict =
                new MaterialDecisionHandoff.Frozen(
                        new Finding("ack", "CONFLICT", left, right, "哪个版本？"), null);
        assertThat(OrderFollowUpPolicy.applies(session(3, "订单重复消费时怎么处理？"), conflict)).isTrue();
        assertThat(OrderFollowUpPolicy.applies(session(3, "说说线程池的拒绝策略。"), conflict)).isFalse();
        var conditions =
                new MaterialDecisionHandoff.Frozen(
                        new Finding("ack", "DIFFERENT_CONDITIONS", left, right, "各自适用什么条件？"), null);
        assertThat(OrderFollowUpPolicy.applies(session(3, "订单重复消费时怎么处理？"), conditions)).isFalse();
    }

    @Test
    void insufficientMaterialFindingCanStillExposeAnExplicitAckTimingGap() {
        var left = new Side("a", 1, "a", "消费者收到订单消息后立即 ACK，然后才执行订单更新。", "普通消费");
        var right = new Side("b", 1, "b", "在数据库事务里写消息去重记录和订单更新，事务提交后才发送 ACK。", "普通消费");
        var session = session(3, "订单服务收到重复消息时，你怎么处理？");
        var finding = new Finding("ack", "INSUFFICIENT", left, right, "现网究竟适用哪一版？");
        assertThat(
                        OrderFollowUpPolicy.applies(
                                session, new MaterialDecisionHandoff.Frozen(finding, null)))
                .isTrue();
        var drill = new Side("b", 1, "b", right.quote(), "故障演练");
        assertThat(
                        OrderFollowUpPolicy.applies(
                                session,
                                new MaterialDecisionHandoff.Frozen(
                                        new Finding(
                                                "ack", "INSUFFICIENT", left, drill, "各自适用什么条件？"),
                                        null)))
                .isFalse();
    }

    @Test
    void switchesGoalOnlyWhenTheRelevantFactIsAvailable() {
        var session = session(3);
        var ackOnly = pending(session, AFTER);
        var ack = update("ACK_ORDER", AFTER, "AFTER_COMMIT");
        assertThat(selected(session, ackOnly, ack).id()).isEqualTo("WRITE_ORDER");

        var write = update("WRITE_ORDER", WRITE, null);
        var explained = pending(session, WRITE + AFTER);
        var selection = selected(session, explained, write, ack);
        assertThat(selection.id()).isEqualTo("AFTER_COMMIT_REDELIVERY");
        assertThat(selection.question()).contains("ACK 丢失", "再次更新订单");
        var result = json.createObjectNode().put("nextQuestion", "宽泛的追问");
        var decision =
                result.putObject("agentDecision").put("action", "FOLLOW_UP").put("gap", "保留已有反馈");
        assertThat(selection.apply(result)).isTrue();
        assertThat(result.path("nextQuestion").asString()).isEqualTo(selection.question());
        assertThat(decision.path("intent").asString()).isEqualTo(selection.label());
        assertThat(decision.path("gap").asString()).isEqualTo("保留已有反馈");

        var verified = pending(session, WRITE + AFTER + RECOVERY);
        assertThat(
                        selected(
                                        session,
                                        verified,
                                        write,
                                        ack,
                                        update("AFTER_COMMIT_REDELIVERY", RECOVERY, null))
                                .id())
                .isEqualTo("REDELIVERY_VERIFICATION");
        var earlyAck = pending(session, WRITE + BEFORE);
        assertThat(
                        selected(
                                        session,
                                        earlyAck,
                                        write,
                                        update("ACK_ORDER", BEFORE, "BEFORE_COMMIT"))
                                .id())
                .isEqualTo("BEFORE_COMMIT_RECOVERY");
        var disputed = ack.deepCopy();
        disputed.put("status", "DISPUTED");
        assertThat(selected(session, explained, write, disputed).id()).isEqualTo("ACK_ORDER");
    }

    @Test
    void rejectsQuotesOutsideTheCurrentAnswerAndKeepsExistingRouting() {
        var session = session(3);
        var oldQuote = update("ACK_ORDER", AFTER, "AFTER_COMMIT");
        assertThatThrownBy(() -> selected(session, pending(session, WRITE), oldQuote))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(() -> selected(session, pending(session, AFTER + AFTER), oldQuote))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(() -> selected(session, pending(session, AFTER), oldQuote, oldQuote))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                selected(
                                        session,
                                        pending(session, AFTER),
                                        update("ACK_ORDER", AFTER, "GUESS")))
                .isInstanceOf(InterviewReviewRejected.class);
        var last = session(1);
        assertThat(selected(last, pending(last, AFTER), oldQuote)).isNull();

        var advance = json.createObjectNode();
        advance.putObject("agentDecision").put("action", "ADVANCE");
        assertThat(selected(session, pending(session, AFTER), oldQuote).apply(advance)).isFalse();
        assertThat(advance.has("nextQuestion")).isFalse();
    }

    private OrderFollowUpPolicy.Selection selected(
            InterviewSession session,
            InterviewTransitions.PendingAnswer pending,
            tools.jackson.databind.node.ObjectNode... updates) {
        var action = json.createObjectNode();
        var array = action.putArray("goalUpdates");
        for (var update : updates) array.add(update);
        InterviewFollowUpGoals goals =
                OrderFollowUpPolicy.observe(OrderFollowUpPolicy.initial(session), action, pending);
        return OrderFollowUpPolicy.select(session, pending, goals);
    }

    private tools.jackson.databind.node.ObjectNode update(
            String id, String quote, String condition) {
        return json.createObjectNode()
                .put("id", id)
                .put("status", condition == null ? "CLARIFIED" : condition)
                .put("quote", quote);
    }

    private static InterviewSession session(int rounds) {
        return session(rounds, "订单消息怎么消费？");
    }

    private static InterviewSession session(int rounds, String opening) {
        var plan = new InterviewAgentState.Competency("order", "消息消费", "核对订单重复消费");
        var training = new InterviewTraining(InterviewTraining.Topic.CONCURRENCY, null);
        var state =
                new InterviewAgentState(
                                "interview-agent-v3", "TOOL", List.of(plan), plan.id(), List.of())
                        .withTraining(training);
        return new InterviewSession(
                        "test",
                        "Java",
                        null,
                        "",
                        null,
                        null,
                        null,
                        null,
                        rounds,
                        null,
                        InterviewState.WAITING_ANSWER,
                        1,
                        List.of(new InterviewTurn("interviewer", opening)))
                .withAgent(state);
    }

    private static InterviewTransitions.PendingAnswer pending(
            InterviewSession session, String answer) {
        return (InterviewTransitions.PendingAnswer)
                new InterviewTransitions().answer(session, answer, "round-one", 1);
    }
}
