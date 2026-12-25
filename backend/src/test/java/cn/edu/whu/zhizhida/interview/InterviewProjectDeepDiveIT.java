package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Competency;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Evaluation;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "ai.provider=mock", "interview.runs.worker-enabled=false",
            "interview.agent.adaptive-routing-enabled=true",
                    "interview.agent.project-deep-dive-enabled=true"
        })
class InterviewProjectDeepDiveIT extends InterviewRunScenario {
    @Autowired InterviewSessionRepository sessions;

    @Test
    void sixAnswersCoverThreeCompetenciesAndReplayMatchesEachPersistedCheckpoint()
            throws Exception {
        String start =
                acceptStart(
                        Map.of(
                                "targetRole",
                                "Java 后端",
                                "mode",
                                "PROJECT_DEEP_DIVE",
                                "totalRounds",
                                6));
        runSuccessfully(start);
        String sessionId = store.get(owner, start).sessionId();
        var answers =
                List.of(
                        "我负责消息消费和去重。",
                        "我为消息编号加了唯一约束。",
                        "重复投递十次只更新一次。",
                        "如果消息编号发生变化就无法去重。",
                        "我选择数据库事务以避免缓存先写成功。",
                        "我用并发重放核对了提交记录。");
        var checkpoints = new ArrayList<InterviewAgentState>();
        for (int round = 1; round <= 6; round++) {
            var current = sessions.findById(owner, sessionId).orElseThrow();
            assertThat(current.state()).isEqualTo(InterviewState.WAITING_ANSWER);
            checkpoints.add(current.agent());
            runSuccessfully(
                    acceptAnswer(sessionId, "deep-dive-" + round, round, answers.get(round - 1)));
        }

        var finished = sessions.findById(owner, sessionId).orElseThrow();
        assertThat(finished.state()).isEqualTo(InterviewState.FINISHED);
        assertThat(finished.turnCount()).isEqualTo(6);
        assertThat(finished.turns())
                .filteredOn(t -> "user".equals(t.speaker()))
                .extracting(InterviewTurn::content)
                .containsExactlyElementsOf(answers);
        var agent = finished.agent();
        assertThat(agent.version()).isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
        assertThat(agent.plan()).hasSize(3);
        assertThat(agent.evaluations())
                .hasSize(6)
                .filteredOn(e -> e.decision().action() == Action.FOLLOW_UP)
                .hasSize(3);
        assertThat(agent.evaluations().stream().map(Evaluation::competencyId).distinct())
                .containsExactlyInAnyOrderElementsOf(
                        agent.plan().stream().map(Competency::id).toList());
        assertThat(agent.evaluations().getLast().decision().action()).isEqualTo(Action.FINISH);
        for (int round = 0; round < checkpoints.size(); round++)
            assertThat(agent.through(round))
                    .as("已答 %d 轮时的完整检查点", round)
                    .isEqualTo(checkpoints.get(round));
    }
}
