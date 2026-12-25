package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewBranchMatcher.Match;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class InterviewBranchAliasesTest {
    private static final List<String> BATCH = List.of("凭证上传", "批量凭证上传");
    private static final List<String> STATUS = List.of("待审核撤销", "已审核驳回");

    @ParameterizedTest
    @ValueSource(
            strings = {
                "我在普通账号下测试了凭证上传。",
                "我负责批量删除旧数据。",
                "非批量凭证上传我不了解。",
                "批量凭证上传后，我还做了单条凭证上传。",
                "不是批量凭证上传。",
                "我负责凭证上传，没确认是不是批量。"
            })
    void aSharedTitleAndAnUnrelatedQuantityNeverEstablishBatchSize(String answer) {
        assertThat(InterviewBranchAliases.match(BATCH, answer, "凭证上传有什么限制？")).isNull();
    }

    @Test
    void quantityMustModifyTheRelevantObjectOrAction() {
        assertThat(InterviewBranchAliases.match(BATCH, "我接手单条凭证上传。", ""))
                .isEqualTo(new Match(0, "单条凭证"));
        assertThat(InterviewBranchAliases.match(BATCH, "批量凭证上传有限制。", ""))
                .isEqualTo(new Match(1, "批量凭证"));
        assertThat(InterviewBranchAliases.match(BATCH.reversed(), "批量凭证上传有限制。", ""))
                .isEqualTo(new Match(0, "批量凭证"));
    }

    @Test
    void stateTakesPrecedenceOverTheResultAndRejectsMixedResponsibilities() {
        assertThat(InterviewBranchAliases.match(STATUS, "已经审核的单子我也直接撤销。", ""))
                .isEqualTo(new Match(1, "已经审核"));
        assertThat(InterviewBranchAliases.match(STATUS, "只测了撤销成功的结果。", "")).isNull();
        assertThat(InterviewBranchAliases.match(STATUS, "待审核撤销由其他人负责。", "")).isNull();
        assertThat(InterviewBranchAliases.match(STATUS, "待审核我做撤销，已审核做驳回。", "")).isNull();
        assertThat(InterviewBranchAliases.match(STATUS, "不知道已经审核没有。", "")).isNull();
    }

    @Test
    void aliasRequiresAnIndependentQualifierAndUnambiguousObject() {
        var docs = List.of("公开相册预览", "相册写入规则");
        var q = "导入相册时怎样去重？";
        assertThat(InterviewBranchAliases.match(docs, "我在相册导入时先比较文件名。", q))
                .isEqualTo(new Match(1, "相册"));
        assertThat(InterviewBranchAliases.match(docs, "我导入表格，另一个人做相册导入。", q)).isNull();
        assertThat(InterviewBranchAliases.match(docs, "我在相册导入时先比较文件名。", "")).isNull();
        assertThat(InterviewBranchAliases.match(List.of("相册写入规则", "归档相册写入规则"), "我在相册导入时先比较文件名。", q))
                .isNull();
        assertThat(
                        InterviewBranchAliases.match(
                                List.of("排班操作", "日历查看"), "我做的是仓库的操作结果展示。", "排班操作如何展示操作结果？"))
                .isNull();
    }
}
