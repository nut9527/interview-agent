package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class InterviewBranchMatcherTest {
    private static final List<String> TITLES = List.of("定期归档", "手工导出");
    private static final String QUESTION = "手工导出时你怎么检查截止时刻，具体读取哪台服务器的时钟？";

    @Test
    void keepsTheTopicEvenWhenAnImplementationIsDisputed() {
        assertThat(InterviewBranchMatcher.match(TITLES, "在我写的归档里，剔除了超时请求。", ""))
                .isEqualTo(new InterviewBranchMatcher.Match(0, "归档"));
        assertThat(InterviewBranchMatcher.match(TITLES, "定期归档用接收时间，从来没读过设备的时钟。", ""))
                .isEqualTo(new InterviewBranchMatcher.Match(0, "定期归档"));
        assertThat(InterviewBranchMatcher.match(TITLES, "手工导出即便超时，我还是直接返回成功。", ""))
                .isEqualTo(new InterviewBranchMatcher.Match(1, "手工导出"));
        assertThat(InterviewBranchMatcher.match(TITLES, "上个版本里，我给手工导出加过检查。", ""))
                .isEqualTo(new InterviewBranchMatcher.Match(1, "手工导出"));
        assertThat(InterviewBranchMatcher.match(TITLES, "做归档的时候，我会先检查状态。", ""))
                .isEqualTo(new InterviewBranchMatcher.Match(0, "归档"));
        assertThat(InterviewBranchMatcher.match(List.of("公开展览", "个人账户设置页"), "我在账户页里查过。", ""))
                .isEqualTo(new InterviewBranchMatcher.Match(1, "账户页"));
        assertThat(InterviewBranchMatcher.match(TITLES, "我直接读取服务器时间，没检查截止时刻。", QUESTION))
                .isEqualTo(new InterviewBranchMatcher.Match(1, "手工导出"));
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "我不做手工导出",
                "手工导出由同事负责。",
                "我没参与手工导出",
                "不是手工导出",
                "我不记得手工导出时是否检查截止时刻。",
                "我负责归档和导出",
                "定期归档和导出都做",
                "归档时保存，导出时删除。",
                "我只做了界面，手工导出的按钮改了颜色。",
                "定期归档还是手工导出？",
                "我写了查询代码。",
                "我不负责导出，服务器检查截止时刻。",
                "我没有看过手工导出的代码。",
                "定期归档我无法判断。",
                "手工导出我没有了解过。"
            })
    void abstainsOnDenialOtherOwnersCompetingSubjectsOrUnrelatedAnswers(String answer) {
        assertThat(InterviewBranchMatcher.match(TITLES, answer, QUESTION)).isNull();
    }

    @Test
    void questionCannotSupplySharedModifiersOrRescueAnUnrelatedAnswer() {
        var names = List.of("入场券校验实现", "离线预检实现");
        assertThat(InterviewBranchMatcher.match(names, "我改了按钮样式，把入场券按钮移到顶部。", "校验入场券时，怎样判断截止时刻？"))
                .isNull();
        assertThat(
                        InterviewBranchMatcher.match(
                                List.of("清单发送实现", "批量清单发送实现"), "我在发送清单前比较正文长度。", "清单发送时怎么比较正文长度？"))
                .isNull();
        assertThat(InterviewBranchMatcher.match(List.of("手工导出", "手工导出"), "手工导出。", QUESTION))
                .isNull();
        assertThat(
                        InterviewBranchMatcher.match(
                                TITLES, "我直接读取服务器时间，没检查截止时刻。", "手工导出和定期归档怎么检查截止时刻，读取哪台服务器的时钟？"))
                .isNull();
    }
}
