package cn.edu.whu.zhizhida.knowledge.api;

import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Finding;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.util.List;

/** 两份归档资料的异步对照结果。引用归属于各自的固定版本。 */
public record KnowledgeMaterialAnalysisView(
        String id,
        String status,
        String leftDocumentId,
        int leftVersion,
        String rightDocumentId,
        int rightVersion,
        String policyVersion,
        String model,
        String failure,
        String usageStatus,
        Long totalTokens,
        Long elapsedMs,
        Scope scope,
        List<Finding> findings) {
    public record Request(
            @NotBlank @Size(max = 64) String leftDocumentId,
            @NotBlank @Size(max = 64) String rightDocumentId) {}

    public record Scope(int leftCompared, int leftTotal, int rightCompared, int rightTotal) {}
}
