package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Decision;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Evaluation;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Level;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Probe;
import cn.edu.whu.zhizhida.interview.api.InterviewMode;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning.Focus;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewProjectGoalsTest {
    private static final String FIRST = "我负责订单消费，消息确认顺序还需要核对。";
    private static final String QUOTE = "事务提交后才确认";
    private static final String LATEST = "补充📝：事务提交后才确认。确认失败时等待重投。";
    private static final Focus FOCUS =
            new Focus(
                    InterviewPlanning.Dimension.TECHNICAL_CORRECTNESS,
                    InterviewPlanning.Scenario.CURRENT,
                    "核对确认时机",
                    "事务提交与确认的先后顺序");
    private final JsonMapper json = new JsonMapper();
    private final InterviewSession session =
            session(InterviewAgentPolicy.ADAPTIVE_VERSION, Action.FOLLOW_UP, FOCUS);

    private InterviewSession session(String version, Action action, Focus focus) {
        var decision =
                new Decision(
                        Level.PARTIAL,
                        "我负责订单消费",
                        "未说明确认时机",
                        action,
                        "ownership",
                        "需要核对顺序",
                        "补充确认时机",
                        Probe.EVIDENCE,
                        "核对顺序",
                        "ownership",
                        focus);
        var policy = new InterviewAgentPolicy();
        var mode = InterviewMode.PROJECT_DEEP_DIVE;
        var plan = policy.adaptivePlan(policy.plan(mode, 6, "", "mock"), mode, 6, true).plan();
        var agent =
                new InterviewAgentState(
                        version,
                        "mock",
                        plan,
                        "ownership",
                        List.of(new Evaluation(1, "ownership", decision)));
        var turns =
                List.of(
                        new InterviewTurn("interviewer", "你负责什么？"),
                        new InterviewTurn("user", FIRST),
                        new InterviewTurn("interviewer", "事务提交和消息确认哪个在先？"));
        return new InterviewSession(
                "project",
                "Java 后端",
                null,
                "",
                null,
                null,
                "",
                mode,
                6,
                null,
                InterviewState.WAITING_ANSWER,
                2,
                turns,
                null,
                agent);
    }

    private InterviewPlanning.GoalReview review(
            InterviewSession current, String answer, ObjectNode action) {
        var pending =
                (InterviewTransitions.PendingAnswer)
                        new InterviewTransitions()
                                .answer(current, answer, "request-2", current.turnCount());
        return InterviewProjectGoals.review(current, pending, action);
    }

    private ObjectNode action(int target, String status, String quote) {
        var action = json.createObjectNode().put("action", "COMPLETE");
        action.putObject("goalReview")
                .put("targetRound", target)
                .put("status", status)
                .put("quote", quote);
        return action;
    }

    private InterviewSession appendReview(
            InterviewSession current, String answer, String status, String nextGoal) {
        int round = current.turnCount();
        var pending =
                (InterviewTransitions.PendingAnswer)
                        new InterviewTransitions()
                                .answer(current, answer, "request-" + round, round);
        var review =
                InterviewProjectGoals.review(
                        current, pending, action(1, status, status.equals("OPEN") ? "" : answer));
        var policy = new InterviewAgentPolicy();
        var route = policy.routing(current.agent(), round, current.totalRounds());
        boolean advance = route.followUpBudget() == 0;
        String target = advance ? route.eligibleNext().getFirst().id() : route.current().id();
        var focus = new Focus(FOCUS.dimension(), FOCUS.scenario(), nextGoal, "验证步骤与记录");
        var decision =
                new Decision(
                        Level.PARTIAL,
                        answer,
                        nextGoal,
                        advance ? Action.ADVANCE : Action.FOLLOW_UP,
                        target,
                        "仍有事实待核对",
                        "补充证据",
                        advance ? Probe.OPENING : Probe.EVIDENCE,
                        nextGoal,
                        target,
                        focus);
        var state =
                policy.advance(
                        current.agent(),
                        round,
                        current.totalRounds(),
                        answer,
                        decision,
                        current.sessionId(),
                        Sha256.hex(answer),
                        current.difficulty(),
                        nextGoal);
        return pending.complete("已记录", nextGoal, "").withAgent(state.withGoalReview(round, review));
    }

    @Test
    void laterClarificationResolvesDisputeWithoutChangingEarlierReplays() {
        var agent = session.agent();
        var first =
                new InterviewAgentPolicy()
                        .advance(
                                agent.through(0),
                                1,
                                6,
                                FIRST,
                                agent.evaluations().getFirst().decision());
        String disputed = "设计写提交后确认，但日志显示提交前已确认。";
        var second = appendReview(session.withAgent(first), disputed, "DISPUTED", "日志属于哪个版本？");
        var third = appendReview(second, "我还没查到发布版本。", "OPEN", "怎样核对生产版本？");
        String clarified = "已核对发布记录，旧版先确认，当前版本提交后确认。";
        var latest = appendReview(third, clarified, "CLARIFIED", "两种顺序各有什么代价？").agent();

        var early = InterviewProjectGoals.history(latest.through(1));
        assertThat(early).hasSize(1);
        assertThat(early.at("/0/status").asString()).isEqualTo("OPEN");
        assertThat(early.get(0).has("quote")).isFalse();
        for (int round : List.of(2, 3)) {
            var replay = InterviewProjectGoals.history(latest.through(round));
            assertThat(replay).hasSize(round);
            assertThat(replay.at("/0/status").asString()).isEqualTo("DISPUTED");
            assertThat(replay.at("/0/answerRound").asInt()).isEqualTo(2);
            assertThat(replay.at("/0/quote").asString()).isEqualTo(disputed);
        }
        var resolved = InterviewProjectGoals.history(latest).get(0);
        assertThat(resolved.path("status").asString()).isEqualTo("CLARIFIED");
        assertThat(resolved.path("answerRound").asInt()).isEqualTo(4);
        assertThat(resolved.path("quote").asString()).isEqualTo(clarified);
    }

    @ParameterizedTest
    @ValueSource(strings = {"CLARIFIED", "DISPUTED"})
    void bindsReviewOfEarlierGoalToTheLatestAnswerAndItsExactUtf16Range(String status) {
        var quote = status.equals("CLARIFIED") ? QUOTE : "设计写提交后确认，但日志显示提交前已确认";
        var answer = "补充📝：" + quote + "。确认失败时等待重投。";
        var result = review(session, answer, action(1, status, quote));
        assertThat(result.targetRound()).isEqualTo(1);
        assertThat(result.status().name()).isEqualTo(status);
        assertThat(result.sourceId()).isEqualTo("project:answer:2");
        assertThat(result.sourceVersion()).isEqualTo(Sha256.hex(answer));
        assertThat(result.offsetStart()).isEqualTo(answer.indexOf(quote));
        assertThat(answer.substring(result.offsetStart(), result.offsetEnd())).isEqualTo(quote);
        assertThat(result.quote()).isEqualTo(quote);
    }

    @Test
    void missingReviewDoesNotInferClarificationAndOpenCannotCiteAnAnswer() {
        assertThat(review(session, LATEST, json.createObjectNode().put("action", "COMPLETE")))
                .isNull();
        var open = review(session, LATEST, action(1, "OPEN", ""));
        assertThat(open.status().name()).isEqualTo("OPEN");
        assertThat(open.sourceId()).isNull();
        assertThat(open.quote()).isEmpty();
        assertThatThrownBy(() -> review(session, LATEST, action(1, "OPEN", QUOTE)))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "确认", FIRST, "事务提交前才确认", "提交后确认失败"})
    void rejectsMissingAmbiguousHistoricalFabricatedOrSplicedQuotes(String quote) {
        assertThatThrownBy(() -> review(session, LATEST, action(1, "CLARIFIED", quote)))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void rejectsSplitEmojiAndModelSuppliedSourceOrOffsets() {
        assertThatThrownBy(
                        () ->
                                review(
                                        session,
                                        LATEST,
                                        action(1, "DISPUTED", LATEST.substring(2, 3))))
                .isInstanceOf(InterviewReviewRejected.class);
        for (var field : List.of("sourceId", "offsetStart")) {
            var forged = action(1, "CLARIFIED", QUOTE);
            ((ObjectNode) forged.path("goalReview")).put(field, "1");
            assertThatThrownBy(() -> review(session, LATEST, forged))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
    }

    @Test
    void onlyCompleteCanReviewAnEarlierNonFinalV6Focus() {
        for (int target : List.of(0, 2, 3)) {
            assertThatThrownBy(() -> review(session, LATEST, action(target, "CLARIFIED", QUOTE)))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
        var valid = action(1, "CLARIFIED", QUOTE);
        assertThatThrownBy(() -> review(session, LATEST, valid.deepCopy().put("action", "REVISE")))
                .isInstanceOf(InterviewReviewRejected.class);
        for (var invalid :
                List.of(
                        session("interview-agent-v5", Action.FOLLOW_UP, FOCUS),
                        session(InterviewAgentPolicy.ADAPTIVE_VERSION, Action.FOLLOW_UP, null),
                        session(InterviewAgentPolicy.ADAPTIVE_VERSION, Action.FINISH, FOCUS))) {
            assertThatThrownBy(() -> review(invalid, LATEST, valid))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
    }
}
