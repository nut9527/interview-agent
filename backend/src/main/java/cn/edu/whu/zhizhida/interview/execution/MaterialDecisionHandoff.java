package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Finding;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Side;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialReview;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialReview.Status;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/** Freezes one advisory finding per session and checks the answer evidence for its disposition. */
@Component
public class MaterialDecisionHandoff {
    static final String CHECKPOINT = "materialAnalysis";
    private static final Set<String> KINDS =
            Set.of("CONFLICT", "DIFFERENT_CONDITIONS", "INSUFFICIENT");
    private final InterviewMaterialAnalysisAccess access;
    private final boolean enabled;

    public MaterialDecisionHandoff(
            InterviewMaterialAnalysisAccess access,
            @Value("${interview.material-analysis.enabled:false}") boolean enabled) {
        this.access = access;
        this.enabled = enabled;
    }

    record Frozen(Finding finding, InterviewMaterialReview previous) {}

    Frozen select(long owner, InterviewSession session) {
        if (!enabled || session.agent() == null || session.agent().training() == null) return null;
        var documents = session.agent().training().knowledge();
        if (documents == null || documents.size() < 2) return null;
        var previous =
                session.agent().evaluations().reversed().stream()
                        .map(evaluation -> evaluation.materialReview())
                        .filter(Objects::nonNull)
                        .findFirst()
                        .orElse(null);
        if (previous != null) {
            return valid(previous.finding(), documents)
                    ? new Frozen(previous.finding(), previous)
                    : null;
        }
        return access.find(owner, documents).stream()
                .filter(finding -> valid(finding, documents))
                .map(finding -> new Frozen(finding, null))
                .findFirst()
                .orElse(null);
    }

    private static boolean valid(Finding finding, List<KnowledgeSnapshot> documents) {
        return finding != null
                && bounded(finding.id(), 128)
                && finding.kind() != null
                && KINDS.contains(finding.kind())
                && bounded(finding.clarification(), 400)
                && finding.left() != null
                && finding.right() != null
                && !Objects.equals(finding.left().documentId(), finding.right().documentId())
                && inSnapshot(finding.left(), documents)
                && inSnapshot(finding.right(), documents);
    }

    private static boolean inSnapshot(Side side, List<KnowledgeSnapshot> documents) {
        if (!bounded(side.chunkId(), 128)
                || !bounded(side.condition(), 400)
                || !bounded(side.quote(), 500)) return false;
        return documents.stream()
                .anyMatch(
                        document -> {
                            if (!document.id().equals(side.documentId())
                                    || document.version() != side.version()
                                    || document.content() == null
                                    || !document.content().contains(side.quote())) return false;
                            return document.excerpts().stream()
                                    .filter(excerpt -> side.chunkId().equals(excerpt.chunkId()))
                                    .map(excerpt -> excerpt.content().contains(side.quote()))
                                    .findFirst()
                                    .orElse(true);
                        });
    }

    static InterviewMaterialReview review(
            Frozen frozen, JsonNode decision, String answer, int round, boolean finalRound) {
        var previous = frozen.previous();
        if (previous != null && previous.status() == Status.CLARIFIED) return previous;
        String quote = decision.path("answerQuote").asString("");
        if (decision.path("findingId").asString("").equals(frozen.finding().id())
                && decision.propertyNames().equals(Set.of("findingId", "status", "answerQuote"))
                && decision.path("answerQuote").isString()) {
            if ("CLARIFIED".equals(decision.path("status").asString()) && bounded(quote, 500)) {
                int first = answer.indexOf(quote);
                if (first >= 0
                        && answer.indexOf(quote, first + 1) < 0
                        && !Character.isLowSurrogate(quote.charAt(0))
                        && !Character.isHighSurrogate(quote.charAt(quote.length() - 1)))
                    return new InterviewMaterialReview(
                            frozen.finding(), Status.CLARIFIED, round, quote);
            }
            if (!finalRound && "ASK".equals(decision.path("status").asString()) && quote.isEmpty())
                return new InterviewMaterialReview(frozen.finding(), Status.ASK, null, null);
        }
        return new InterviewMaterialReview(frozen.finding(), Status.DEFER, null, null);
    }

    private static boolean bounded(String text, int limit) {
        return text != null && !text.isBlank() && text.length() <= limit;
    }
}
