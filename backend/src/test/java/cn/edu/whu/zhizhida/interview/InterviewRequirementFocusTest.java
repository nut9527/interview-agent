package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.common.UserInputException;
import cn.edu.whu.zhizhida.evaluation.EvaluationEngine;
import cn.edu.whu.zhizhida.interview.api.InterviewMode;
import cn.edu.whu.zhizhida.interview.api.InterviewService.InterviewStartRequest;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import cn.edu.whu.zhizhida.interview.execution.InterviewEvidenceTools;
import cn.edu.whu.zhizhida.jobs.api.TargetJob;
import cn.edu.whu.zhizhida.resume.api.ResumeProfile;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class InterviewRequirementFocusTest {
    private static final String QUOTE = "负责订单去重及消息补偿";
    private final JsonMapper json = new JsonMapper();
    private TargetJob job =
            new TargetJob(
                    "job",
                    3,
                    "服务端开发",
                    "",
                    "",
                    "",
                    null,
                    "任职要求\n" + "说明。".repeat(5000) + QUOTE,
                    List.of(
                            new TargetJob.Requirement(
                                    "a", "缓存运维", TargetJob.Kind.BONUS, List.of(), null),
                            new TargetJob.Requirement(
                                    "b", "订单幂等", TargetJob.Kind.MUST, List.of("订单"), QUOTE)),
                    null);
    private ResumeProfile resume =
            new ResumeProfile(
                    7L,
                    "测试用户",
                    "服务端开发",
                    "技能清单",
                    List.of("订单"),
                    List.of(),
                    List.of(),
                    List.of(),
                    List.of(),
                    "classic",
                    2L);
    private final InterviewStateMachine machine =
            new InterviewStateMachine(
                    null,
                    () -> 7L,
                    AiMode.MOCK,
                    id -> resume,
                    id -> job,
                    null,
                    null,
                    null,
                    null,
                    new EvaluationEngine(),
                    null,
                    true,
                    false);

    private InterviewStartRequest request(String requirement, long revision, InterviewMode mode) {
        return new InterviewStartRequest(
                "自填标题",
                null,
                7L,
                null,
                mode,
                1,
                "job",
                revision,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                requirement);
    }

    @Test
    void fixedQuestionUsesTheSelectedRequirementAndSurvivesNewMaterialsAndReplay() {
        var prepared = machine.prepareStart(request("b", 3, InterviewMode.GENERAL));
        var frozen = json.readValue(json.writeValueAsString(prepared), InterviewSession.class);
        var previous = frozen.preparation().targetJobSnapshot();
        job =
                new TargetJob(
                        "job",
                        4,
                        "新岗位",
                        "",
                        "",
                        "",
                        null,
                        "其他职责",
                        List.of(
                                new TargetJob.Requirement(
                                        "b", "新要求", TargetJob.Kind.MUST, List.of(), null)),
                        null);
        resume = resume.withRevision(3);
        var opening = machine.fixedOpening(frozen);
        assertThat(opening).contains("订单幂等", "没有相关经历").doesNotContain("缓存运维", "新要求", "已满足");
        var session = machine.opened(frozen, opening);
        var transitions = new InterviewTransitions();
        var pending =
                (InterviewTransitions.PendingAnswer) transitions.answer(session, "只读过文档", "one", 1);
        assertThat(machine.runContext(session, pending, List.of())).contains(QUOTE);
        var finished = pending.complete("尚未验证", null, "本场结束");
        var replayed = transitions.replay(finished, "只读过文档", "one", 1).orElseThrow();
        assertThat(previous.revision()).isEqualTo(3);
        assertThat(previous.requirements().getLast().sourceText()).isEqualTo(QUOTE);
        assertThat(replayed.preparation().targetJobSnapshot()).isEqualTo(previous);
        assertThat(replayed.preparation().targetRequirementId()).isEqualTo("b");
        assertThat(replayed.preparation().followUps()).isEmpty();
        assertThat(replayed.resumeRevision()).isEqualTo(2L);
        var next = machine.prepareStart(request("b", 4, InterviewMode.GENERAL));
        assertThat(machine.fixedOpening(next)).contains("新要求").doesNotContain("订单幂等");
        assertThat(next.resumeRevision()).isEqualTo(3L);
    }

    @Test
    void longResumeIsMarkedPartialAndNeverAddsAnEmptyProjectSource() {
        resume =
                new ResumeProfile(
                        7L,
                        "测试用户",
                        "开发",
                        "摘要",
                        List.of("订单"),
                        List.of(),
                        List.of("经历".repeat(6100), "末尾的真实项目"),
                        List.of(),
                        List.of(),
                        "classic");
        var session = machine.prepareStart(request("b", 3, InterviewMode.GENERAL));
        var sections = new InterviewEvidenceTools(json, null, List.of()).sections(session);
        assertThat(session.resumeSnapshot()).hasSize(12000).doesNotContain("末尾的真实项目");
        assertThat(sections).noneMatch(section -> section.type().equals("project"));
        assertThat(sections)
                .filteredOn(section -> section.type().equals("resume"))
                .isNotEmpty()
                .allMatch(InterviewEvidenceTools.Section::truncated);
        assertThat(machine.fixedOpening(session)).contains("订单幂等").doesNotContain("缺少", "未达到");
    }

    @Test
    void staleOrUnknownRequirementsNeverFallBackToAnArbitraryOpening() {
        assertThatThrownBy(() -> machine.prepareStart(request("b", 2, InterviewMode.GENERAL)))
                .isInstanceOf(BusinessException.class)
                .hasMessageContaining("已更新");
        assertThatThrownBy(() -> machine.prepareStart(request("missing", 3, InterviewMode.GENERAL)))
                .isInstanceOf(UserInputException.class);
        assertThatThrownBy(
                        () ->
                                machine.prepareStart(
                                        request("b", 3, InterviewMode.PROJECT_DEEP_DIVE)))
                .isInstanceOf(UserInputException.class);
    }

    @Test
    void ordinaryStartsKeepTheOriginalCommandShapeAndUseTheAgentOpening() {
        var original = request(null, 3, InterviewMode.GENERAL);
        assertThat(json.valueToTree(original).has("targetRequirementId")).isFalse();
        assertThat(
                        json.valueToTree(request("b", 3, InterviewMode.GENERAL))
                                .path("targetRequirementId")
                                .asString())
                .isEqualTo("b");
        var session = machine.prepareStart(original);
        assertThat(session.preparation()).isNull();
        assertThat(machine.fixedOpening(session)).isNull();
    }
}
