package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Probe;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals.Goal;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals.Status;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions.PendingAnswer;
import java.util.Arrays;
import java.util.EnumMap;
import java.util.EnumSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Turns grounded answer observations into one bounded follow-up for the order-consumer scenario.
 */
final class OrderFollowUpPolicy {
    static final String CHECKPOINT = "followUpGoals";
    static final String SELECTION = "followUpSelection";
    private static final Set<String> ACK_CONDITIONS = Set.of("AFTER_COMMIT", "BEFORE_COMMIT");
    private static final Pattern EARLY_ACK =
            Pattern.compile("收到.{0,20}(?:立即|即|就)\\s*(?:ack|确认)|先\\s*(?:ack|确认)");
    private static final Pattern LATE_ACK =
            Pattern.compile("(?:提交|落库|落盘)(?:之后|以后|后).{0,12}(?:ack|确认)");

    enum Objective {
        WRITE_ORDER("去重与订单写入顺序", Probe.CLARIFY, "你们在订单更新的哪一步做消息去重？如果单独写去重记录，它与订单更新的先后顺序和事务边界是什么？"),
        ACK_ORDER("现网 ACK 时机", Probe.CLARIFY, "你们这套订单消息去重流程里，需要更新订单的一次消费是在数据库事务提交前还是提交后发送 ACK？"),
        AFTER_COMMIT_REDELIVERY(
                "提交后 ACK 丢失时的重投处理", Probe.COUNTEREXAMPLE, "如果数据库已经提交，但 ACK 丢失导致消息重投，你们怎么避免再次更新订单？"),
        BEFORE_COMMIT_RECOVERY(
                "先 ACK 后写库失败时的恢复",
                Probe.COUNTEREXAMPLE,
                "如果先发 ACK，接着订单事务失败，即使没有消息重投，你们靠什么发现并恢复这笔未完成的订单更新？"),
        REDELIVERY_VERIFICATION(
                "提交后重投的验证证据", Probe.EVIDENCE, "你怎么验证数据库已提交但 ACK 丢失的消息重投后，订单确实只更新了一次？"),
        CONCURRENT_DEDUPLICATION(
                "并发重投时的去重保护", Probe.COUNTEREXAMPLE, "如果同一消息同时投递给两个消费者，你们用什么约束保证最多只有一个消费者提交订单更新？");

        private final String label;
        private final Probe preferred;
        private final String question;

        Objective(String label, Probe preferred, String question) {
            this.label = label;
            this.preferred = preferred;
            this.question = question;
        }

        Goal open() {
            return new Goal(name(), label, Status.OPEN, null, null);
        }

        String question() {
            return question;
        }
    }

    record Selection(String id, String label, Probe probe, String question) {
        boolean apply(JsonNode result) {
            if (!(result.path("agentDecision") instanceof ObjectNode decision)
                    || !Action.FOLLOW_UP.name().equals(decision.path("action").asString()))
                return false;
            ((ObjectNode) result).put("nextQuestion", question);
            decision.put("intent", label).put("probe", probe.name());
            return true;
        }
    }

    private OrderFollowUpPolicy() {}

    static boolean applies(InterviewSession session, MaterialDecisionHandoff.Frozen material) {
        var training = session.agent().training();
        if (training.topic() != InterviewTraining.Topic.CONCURRENCY
                || session.agent().plan().size() != 1
                || material == null) return false;
        String opening =
                session.turns().stream()
                        .filter(turn -> "interviewer".equals(turn.speaker()))
                        .map(InterviewSession.InterviewTurn::content)
                        .findFirst()
                        .orElse("")
                        .toLowerCase(Locale.ROOT);
        if (!opening.contains("订单")
                || !(opening.contains("重复")
                        || opening.contains("去重")
                        || opening.contains("幂等")
                        || opening.contains("重投")
                        || mentionsAck(opening))) return false;
        var finding = material.finding();
        String left = finding.left().quote().toLowerCase(Locale.ROOT);
        String right = finding.right().quote().toLowerCase(Locale.ROOT);
        if ("INSUFFICIENT".equals(finding.kind())
                && finding.left().condition().strip().equals(finding.right().condition().strip())) {
            // Unknown applicability does not prevent clarification of explicitly opposing timings.
            // Keep the material verdict unchanged, including its uncertainty about the live
            // version.
            return (left.contains("订单") || right.contains("订单"))
                    && (opposingTimings(left, right) || opposingTimings(right, left));
        }
        return "CONFLICT".equals(finding.kind())
                && mentionsAck(left)
                && mentionsAck(right)
                && (left.contains("订单") || right.contains("订单"))
                && (left.contains("事务") || right.contains("事务"));
    }

    private static boolean opposingTimings(String early, String late) {
        return EARLY_ACK.matcher(early).find()
                && !LATE_ACK.matcher(early).find()
                && LATE_ACK.matcher(late).find()
                && !EARLY_ACK.matcher(late).find();
    }

    private static boolean mentionsAck(String text) {
        return text.contains("ack") || text.contains("确认");
    }

    static InterviewFollowUpGoals initial(InterviewSession session) {
        var previous =
                session.agent().evaluations().reversed().stream()
                        .map(e -> e.followUpGoals())
                        .filter(Objects::nonNull)
                        .filter(
                                g ->
                                        g.goals().stream()
                                                .anyMatch(goal -> "ACK_ORDER".equals(goal.id())))
                        .findFirst();
        var goals =
                previous.map(InterviewFollowUpGoals::goals)
                        .orElseGet(
                                () ->
                                        Arrays.stream(Objective.values())
                                                .map(Objective::open)
                                                .toList());
        return new InterviewFollowUpGoals(goals, null);
    }

    static InterviewFollowUpGoals observe(
            InterviewFollowUpGoals base, JsonNode action, PendingAnswer pending) {
        JsonNode updates = action.path("goalUpdates");
        if (updates.isMissingNode()) return base;
        if (!updates.isArray() || updates.size() > Objective.values().length) throw invalidUpdate();
        var goals = new EnumMap<Objective, Goal>(Objective.class);
        base.goals().forEach(goal -> goals.put(Objective.valueOf(goal.id()), goal));
        var seen = EnumSet.noneOf(Objective.class);
        String answer = pending.turns().getLast().content();
        for (var update : updates) {
            String id = update.path("id").asString("");
            var objective =
                    Arrays.stream(Objective.values())
                            .filter(value -> value.name().equals(id))
                            .findFirst()
                            .orElseThrow(OrderFollowUpPolicy::invalidUpdate);
            String state = update.path("status").asString("");
            boolean timing = objective == Objective.ACK_ORDER && ACK_CONDITIONS.contains(state);
            boolean clarified =
                    objective == Objective.ACK_ORDER ? timing : "CLARIFIED".equals(state);
            if (!update.propertyNames().equals(Set.of("id", "status", "quote"))
                    || !seen.add(objective)
                    || (!clarified && !"DISPUTED".equals(state))) throw invalidUpdate();
            var cited = update.path("quote");
            if (!cited.isString() || !ownsQuote(answer, cited.asString())) throw invalidUpdate();
            goals.put(
                    objective,
                    new Goal(
                            id,
                            objective.label,
                            clarified ? Status.CLARIFIED : Status.DISPUTED,
                            pending.answeredCount(),
                            cited.asString(),
                            timing ? state : null));
        }
        return new InterviewFollowUpGoals(List.copyOf(goals.values()), null);
    }

    private static boolean ownsQuote(String answer, String quote) {
        if (quote.isBlank()
                || quote.length() < 4
                || quote.length() > 500
                || Character.isLowSurrogate(quote.charAt(0))
                || Character.isHighSurrogate(quote.charAt(quote.length() - 1))) return false;
        int at = answer.indexOf(quote);
        return at >= 0 && answer.indexOf(quote, at + 1) < 0;
    }

    private static InterviewReviewRejected invalidUpdate() {
        return InterviewReviewRejected.followUpGoalEvidence();
    }

    static Selection select(
            InterviewSession session, PendingAnswer pending, InterviewFollowUpGoals state) {
        if (pending.finalRound()) return null;
        var routing =
                new InterviewAgentPolicy()
                        .routing(session.agent(), pending.answeredCount(), session.totalRounds());
        if (!routing.allowedActions().contains(Action.FOLLOW_UP)
                || routing.allowedProbes().isEmpty()) return null;
        var asked =
                session.agent().evaluations().stream()
                        .map(e -> e.followUpGoals())
                        .filter(Objects::nonNull)
                        .map(InterviewFollowUpGoals::selectedGoalId)
                        .filter(Objects::nonNull)
                        .collect(Collectors.toSet());
        var goals = new EnumMap<Objective, Goal>(Objective.class);
        state.goals().forEach(goal -> goals.put(Objective.valueOf(goal.id()), goal));
        String timing = goals.get(Objective.ACK_ORDER).condition();
        for (var objective : Objective.values()) {
            if (goals.get(objective).status() == Status.CLARIFIED
                    || asked.contains(objective.name())) continue;
            boolean eligible =
                    switch (objective) {
                        case WRITE_ORDER, ACK_ORDER -> true;
                        case AFTER_COMMIT_REDELIVERY -> "AFTER_COMMIT".equals(timing);
                        case BEFORE_COMMIT_RECOVERY -> "BEFORE_COMMIT".equals(timing);
                        case REDELIVERY_VERIFICATION ->
                                "AFTER_COMMIT".equals(timing)
                                        && goals.get(Objective.AFTER_COMMIT_REDELIVERY).status()
                                                == Status.CLARIFIED;
                        case CONCURRENT_DEDUPLICATION ->
                                goals.get(Objective.WRITE_ORDER).status() == Status.CLARIFIED;
                    };
            if (!eligible) continue;
            // Preserve the round policy's restrictions even when the preferred probe was used
            // earlier.
            Probe probe =
                    routing.allowedProbes().contains(objective.preferred)
                            ? objective.preferred
                            : routing.allowedProbes().getFirst();
            return new Selection(objective.name(), objective.label, probe, objective.question);
        }
        return null;
    }
}
