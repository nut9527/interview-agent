package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentReference;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult.Evidence;
import cn.edu.whu.zhizhida.interview.InterviewAssessmentSources;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.ShadowReview;
import java.util.*;
import tools.jackson.databind.JsonNode;

record ShadowReviewCandidate(String dimension, String claim, List<Source> sources) {
    record Source(String sourceId, String kind, String version, String quote, String excerpt) {}

    record Selection(String trigger, ShadowReviewCandidate candidate) {}

    private record Item(String dimension, AssessmentResult.Claim claim, boolean major) {}

    static Selection select(long owner, InterviewSession session, int round, boolean control) {
        if (session.agent() == null) return null;
        var evaluation =
                session.agent().evaluations().stream()
                        .filter(e -> e.round() == round)
                        .findFirst()
                        .orElse(null);
        if (evaluation == null || evaluation.assessment() == null || round < 1) return null;
        var answer =
                session.turns().stream()
                        .filter(t -> "user".equals(t.speaker()))
                        .skip(round - 1L)
                        .map(InterviewSession.InterviewTurn::content)
                        .findFirst()
                        .orElse(null);
        if (answer == null) return null;
        var assessment = evaluation.assessment();
        var evidence = new HashMap<String, Evidence>();
        var items = new ArrayList<Item>();
        if (assessment.detail() != null) {
            assessment.detail().evidence().forEach(e -> evidence.put(e.evidenceId(), e));
            assessment
                    .detail()
                    .items()
                    .forEach(
                            i ->
                                    items.add(
                                            new Item(
                                                    i.dimension().name(),
                                                    i.claim(),
                                                    i.majorCorrection())));
        }
        assessment.evidence().forEach(e -> evidence.put(e.evidenceId(), e));
        assessment
                .items()
                .forEach(i -> items.add(new Item(i.dimension().name(), i.claim(), false)));
        List<AssessmentReference> refs;
        try {
            refs =
                    InterviewAssessmentSources.references(
                            owner,
                            session.agent().training(),
                            evaluation.knowledgeSources() == null
                                    ? List.of()
                                    : evaluation.knowledgeSources());
        } catch (IllegalArgumentException invalidSnapshot) {
            // 旧快照无法重建时，跳过这轮可选复核。
            return null;
        }
        Selection selected = null;
        var priority = List.of("MAJOR_CORRECTION", "CONFLICT", "SELF_REPORT", "CONTROL");
        for (var item : items) {
            var c = item.claim();
            if (c == null
                    || c.evidenceIds().isEmpty()
                    || c.status() == AssessmentResult.ClaimStatus.INSUFFICIENT) continue;
            var sources = new ArrayList<Source>();
            for (String id : c.evidenceIds()) {
                var source =
                        window(
                                owner,
                                evidence.get(id),
                                session.sessionId() + ":answer:" + round,
                                answer,
                                refs);
                if (source == null) break;
                sources.add(source);
            }
            if (sources.size() != c.evidenceIds().size()) continue;
            String trigger;
            if (item.major()) trigger = "MAJOR_CORRECTION";
            else if (c.status() == AssessmentResult.ClaimStatus.DISPUTED
                    || c.status() == AssessmentResult.ClaimStatus.CONTRADICTED)
                trigger = "CONFLICT";
            else if (sources.stream().allMatch(s -> s.kind().equals("ANSWER_SELF_REPORT")))
                trigger = "SELF_REPORT";
            else if (control) trigger = "CONTROL";
            else continue;
            if (selected == null
                    || priority.indexOf(trigger) < priority.indexOf(selected.trigger()))
                selected =
                        new Selection(
                                trigger,
                                new ShadowReviewCandidate(
                                        item.dimension(), c.claimText(), List.copyOf(sources)));
        }
        return selected;
    }

    private static Source window(
            long owner,
            Evidence e,
            String answerId,
            String answer,
            List<AssessmentReference> refs) {
        if (e == null || e.ownerId() != owner || e.validity() != AssessmentResult.Validity.VALID)
            return null;
        String text;
        if ("ANSWER_SELF_REPORT".equals(e.sourceType())
                && answerId.equals(e.sourceId())
                && Sha256.hex(answer).equals(e.sourceVersion())) {
            text = answer;
        } else {
            text =
                    refs.stream()
                            .filter(
                                    ref ->
                                            ref.sourceType().equals(e.sourceType())
                                                    && ref.sourceId().equals(e.sourceId())
                                                    && ref.version().equals(e.sourceVersion()))
                            .map(AssessmentReference::text)
                            .findFirst()
                            .orElse(null);
        }
        if (text == null
                || !Sha256.hex(text).equals(e.sourceHash())
                || e.offsetStart() < 0
                || e.offsetEnd() > text.length()
                || e.offsetEnd() <= e.offsetStart()
                || !text.substring(e.offsetStart(), e.offsetEnd()).equals(e.quote())) return null;
        int from = Math.max(0, e.offsetStart() - 240);
        int to = Math.min(text.length(), e.offsetEnd() + 240);
        if (from > 0 && Character.isLowSurrogate(text.charAt(from))) from--;
        if (to < text.length() && Character.isLowSurrogate(text.charAt(to))) to++;
        return new Source(
                e.evidenceId(),
                e.sourceType(),
                e.sourceVersion(),
                e.quote(),
                text.substring(from, to));
    }

    ShadowReview.Verdict validate(JsonNode value) {
        if (!value.isObject()
                || !value.propertyNames().equals(Set.of("status", "reason", "citations")))
            throw invalid();
        String status = value.path("status").asString("");
        String reason = value.path("reason").asString("");
        var citations = value.path("citations");
        if (!Set.of("SUPPORTED", "CONTRADICTED", "INSUFFICIENT").contains(status)
                || !value.path("reason").isString()
                || reason.isBlank()
                || reason.length() > 1600
                || reason.trim().equals(claim.trim())
                || !citations.isArray()
                || citations.size() > 12
                || (citations.isEmpty() && !status.equals("INSUFFICIENT"))) throw invalid();
        var quotes = new ArrayList<ShadowReview.Quote>();
        for (var node : citations) {
            if (!node.isObject()
                    || !node.propertyNames().equals(Set.of("sourceId", "quote"))
                    || !node.path("quote").isString()) throw invalid();
            String id = node.path("sourceId").asString(""), quote = node.path("quote").asString("");
            var source =
                    sources.stream()
                            .filter(s -> s.sourceId().equals(id))
                            .findFirst()
                            .orElseThrow(ShadowReviewCandidate::invalid);
            int start = source.excerpt().indexOf(quote);
            if (quote.isBlank()
                    || quote.length() > 1200
                    || start < 0
                    || source.excerpt().indexOf(quote, start + 1) >= 0
                    || Character.isLowSurrogate(quote.charAt(0))
                    || Character.isHighSurrogate(quote.charAt(quote.length() - 1))
                    || reason.trim().equals(quote.trim())) throw invalid();
            var citation = new ShadowReview.Quote(id, quote);
            if (quotes.contains(citation)) throw invalid();
            quotes.add(citation);
        }
        return new ShadowReview.Verdict(status, reason, List.copyOf(quotes));
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("INVALID_REVIEW");
    }
}
