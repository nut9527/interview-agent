package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.interview.InterviewBoundaryQuestion;
import cn.edu.whu.zhizhida.interview.InterviewClaimBinding;
import cn.edu.whu.zhizhida.interview.InterviewDecisionContract;
import cn.edu.whu.zhizhida.interview.InterviewFactPlanning;
import cn.edu.whu.zhizhida.interview.InterviewProjectGoals;
import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.InterviewRunModel;
import cn.edu.whu.zhizhida.interview.InterviewStateMachine;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialReview;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning.GoalReview;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.observability.AgentTelemetry;
import cn.edu.whu.zhizhida.observability.AgentTelemetry.Stage;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;

final class InterviewValidateStage {
    private static final Logger log = LoggerFactory.getLogger(InterviewRunWorker.class);
    private static final int MAX_COMMIT_RETRIES = 2;
    private static final long COMMIT_RETRY_DELAY_MILLIS = 10;
    private final InterviewRunStore store;
    private final InterviewStateMachine machine;
    private final InterviewRunModel model;
    private final ObjectMapper json;
    private final AgentTelemetry telemetry;
    private final RunEvidence evidence;
    private final InterviewModelStage modelStage;

    InterviewValidateStage(
            InterviewRunStore store,
            InterviewStateMachine machine,
            InterviewRunModel model,
            ObjectMapper json,
            AgentTelemetry telemetry,
            RunEvidence evidence,
            InterviewModelStage modelStage) {
        this.store = store;
        this.machine = machine;
        this.model = model;
        this.json = json;
        this.telemetry = telemetry;
        this.evidence = evidence;
        this.modelStage = modelStage;
    }

    boolean commitFixedOpening(InterviewRunStore.Claim c, RunInput input, ExecutionTrace trace) {
        if (!input.opening()) return false;
        String question = machine.fixedOpening(input.session());
        if (question == null) return false;
        trace.phase = "COMMIT";
        telemetry.observe(
                Stage.COMMIT,
                () -> {
                    commit(c, machine.opened(input.session(), question), true);
                    return null;
                });
        return true;
    }

    void validateAction(RunContext execution, ExecutionTrace trace) {
        var cp = execution.checkpoint();
        boolean goalPolicy = cp.has(OrderFollowUpPolicy.CHECKPOINT);
        boolean project =
                cp.has("evidenceDirectory") && model.tracksProjectGoals(execution.session());
        boolean facts = false;
        try {
            var binding = RunEvidence.binding(execution, evidence.verifiedReviewSources(execution));
            facts = model.plansFacts(execution.session(), execution.pending(), cp, binding);
            String content = cp.path("response").path("content").asString();
            var action =
                    facts
                            ? InterviewDecisionContract.parseFactAction(json, content)
                            : project
                                    ? InterviewDecisionContract.parseProjectAction(json, content)
                                    : goalPolicy
                                            ? model.validateGoalAction(content)
                                            : model.validateAction(content);
            var review =
                    project
                            ? InterviewProjectGoals.review(
                                    execution.session(), execution.pending(), action)
                            : null;
            if (binding != null && !binding.directory().equals(cp.path("evidenceDirectory")))
                throw new RunFailureException("RUN_CHECKPOINT_INVALID");
            var proposal =
                    binding == null
                            ? null
                            : model.actionBinding(execution.session(), binding).prepare(action);
            if (proposal != null) {
                action = proposal.action();
                if (model.evidenceContrastEnabled()) EvidenceReview.verifyContrasts(action);
            }
            if (goalPolicy) action = EvidenceReview.compactUnresolved(action);

            EvidenceReview.validate(
                    action, evidence.evidenceSources(execution), execution.opening());
            if (facts && action.hasNonNull("fact")) {
                var plan =
                        InterviewFactPlanning.plan(
                                action, execution.pending(), execution.context());
                cp.set("factPlan", json.valueToTree(plan));
            }
            if (goalPolicy && "COMPLETE".equals(action.path("action").asString())) {
                var base =
                        json.treeToValue(
                                cp.path(OrderFollowUpPolicy.CHECKPOINT),
                                InterviewFollowUpGoals.class);
                var goals = OrderFollowUpPolicy.observe(base, action, execution.pending());
                var selection =
                        OrderFollowUpPolicy.select(execution.session(), execution.pending(), goals);
                cp.set(OrderFollowUpPolicy.CHECKPOINT, json.valueToTree(goals));
                if (selection != null)
                    cp.set(OrderFollowUpPolicy.SELECTION, json.valueToTree(selection));
            }
            boolean revise = EvidenceReview.apply(cp, action);
            if (review != null) cp.set("projectGoalReview", json.valueToTree(review));
            if (proposal != null) {
                cp.set("approvedClaims", proposal.claims());
                if (proposal.boundary() != null) cp.set("verifiedBoundary", proposal.boundary());
            }
            if (revise) {
                cp.put("stage", "MODEL");
                cp.withArray("messages")
                        .add(
                                json.createObjectNode()
                                        .put("role", "user")
                                        .put("content", InterviewDecisionContract.REVISION_PROMPT));
                store.checkpoint(
                        execution.claim(),
                        cp.toString(),
                        "MODEL",
                        "evidence.revising",
                        "发现证据缺口，正在调整取证");
                return;
            }
        } catch (InterviewReviewRejected ex) {
            var row = store.get(execution.claim().owner(), execution.claim().id());
            log.warn(
                    "run.action_rejected runId={} attemptId={} epoch={} phase=ACTION_VALIDATE"
                            + " code=MODEL_ACTION_INVALID reason={} fieldPath={} repaired={} detail={}",
                    execution.claim().id(),
                    trace.attemptId,
                    execution.claim().epoch(),
                    ex.reason(),
                    ex.fieldPath(),
                    cp.path("actionRepaired").asBoolean(),
                    ex.detailCode());
            var budget = execution.budget();
            if (cp.path("actionRepaired").asBoolean()
                    || row.attempts() >= budget.attemptLimit("ACTION", false))
                throw new RunFailureException("MODEL_ACTION_INVALID");
            cp.put("actionRepaired", true).put("stage", "MODEL");
            cp.withArray("messages")
                    .add(
                            json.createObjectNode()
                                    .put("role", "user")
                                    .put(
                                            "content",
                                            (cp.has("evidenceDirectory")
                                                                    ? model.boundActionRepair()
                                                                    : InterviewDecisionContract
                                                                            .ACTION_REPAIR)
                                                            .formatted(ex.repairFeedback())
                                                    + (project ? InterviewProjectGoals.REPAIR : "")
                                                    + (facts ? InterviewFactPlanning.ACTION : "")
                                                    + (goalPolicy
                                                            ? " 同时保留按本轮原文核对的 goalUpdates 数组。"
                                                            : "")));
            store.checkpoint(
                    execution.claim(), cp.toString(), "MODEL", "action.repairing", "正在核对行动格式");
            return;
        }
        modelStage.enterFinal(execution);
    }

    // 接管或修复时从已经绑定当前回答的 ACTION 重建候选，不信任检查点里单独保存的目标列表。
    private InterviewFactPlanning.Plan verifiedPlan(RunContext execution) {
        var cp = execution.checkpoint();
        var history = cp.path("evidenceHistory");
        var action = history.path(history.size() - 1);
        if (!action.hasNonNull("fact") && !cp.has("factPlan")) return null;
        if (!action.hasNonNull("fact")
                || !"COMPLETE".equals(action.path("action").asString())
                || !cp.has("evidenceDirectory")
                || !action.path("checks").equals(cp.path("evidenceReview"))
                || !model.plansFacts(
                        execution.session(),
                        execution.pending(),
                        cp,
                        RunEvidence.binding(execution, evidence.verifiedReviewSources(execution))))
            throw new RunFailureException("RUN_CHECKPOINT_INVALID");
        InterviewFactPlanning.Plan plan;
        try {
            plan = InterviewFactPlanning.plan(action, execution.pending(), execution.context());
        } catch (InterviewReviewRejected invalidSavedAction) {
            // 之前已通过校验的 ACTION 无法重建，不能用新的 FINAL 响应修补已损坏的检查点。
            throw new RunFailureException("RUN_CHECKPOINT_INVALID");
        }
        if (!cp.path("factPlan").equals(json.valueToTree(plan)))
            throw new RunFailureException("RUN_CHECKPOINT_INVALID");
        return plan;
    }

    boolean validateAndCommit(RunContext execution, ExecutionTrace trace) {
        var c = execution.claim();
        var cp = execution.checkpoint();
        var session = execution.session();
        var pending = execution.pending();
        var context = execution.context();
        boolean opening = execution.opening();
        store.checkpoint(c, cp.toString(), "VALIDATE", "output.validating", "正在校验本轮结果");
        InterviewSession candidate;
        var material = cp.path(MaterialDecisionHandoff.CHECKPOINT);
        var factPlan = verifiedPlan(execution);
        try {
            candidate =
                    telemetry.observe(
                            Stage.VALIDATE,
                            () -> {
                                String content = cp.path("response").path("content").asString();
                                var envelope =
                                        factPlan != null
                                                ? InterviewDecisionContract.parseFactFinal(
                                                        json, content)
                                                : material.isObject()
                                                        ? InterviewDecisionContract
                                                                .parseMaterialFinal(json, content)
                                                        : null;
                                content =
                                        envelope == null
                                                ? model.finalContent(content)
                                                : envelope.path("result").toString();
                                var result = json.readTree(content);
                                if (cp.has("evidenceDirectory")) {
                                    InterviewClaimBinding.expand(result, cp.path("approvedClaims"));
                                    InterviewClaimBinding.completeForcedFollowUp(result, context);
                                    InterviewBoundaryQuestion.render(
                                            result,
                                            cp.path("followUpTarget"),
                                            session.resumeSnapshot(),
                                            pending.turns());
                                    if (result.path("nextQuestion").isString())
                                        InterviewClaimBinding.validateQuestion(
                                                result.path("nextQuestion").asString());
                                    content = result.toString();
                                }
                                EvidenceReview.validateFinal(
                                        result,
                                        cp.path("evidenceReview"),
                                        evidence.evidenceSources(execution));
                                var selection =
                                        cp.has(OrderFollowUpPolicy.SELECTION)
                                                ? json.treeToValue(
                                                        cp.path(OrderFollowUpPolicy.SELECTION),
                                                        OrderFollowUpPolicy.Selection.class)
                                                : null;
                                String selected =
                                        selection != null && selection.apply(result)
                                                ? selection.id()
                                                : null;
                                if (selected != null) content = result.toString();
                                var verified = evidence.verifiedReviewSources(execution);
                                var validated =
                                        verified.isEmpty()
                                                ? model.validate(
                                                        c.owner(), machine, session, pending,
                                                        context, content)
                                                : model.validate(
                                                        c.owner(), machine, session, pending,
                                                        context, content, verified);
                                if (pending == null || validated.agent() == null) return validated;
                                if (factPlan != null) {
                                    var decision =
                                            validated.agent().evaluations().getLast().decision();
                                    var goals = factPlan.select(envelope, decision.action());
                                    return validated.withAgent(
                                            validated
                                                    .agent()
                                                    .withFollowUpGoals(
                                                            pending.answeredCount(), goals));
                                }
                                if (cp.has("projectGoalReview")) {
                                    var review =
                                            json.treeToValue(
                                                    cp.path("projectGoalReview"), GoalReview.class);
                                    var history = cp.path("evidenceHistory");
                                    if (!cp.has("evidenceDirectory")
                                            || !model.tracksProjectGoals(session)
                                            || history.isEmpty()
                                            || !review.equals(
                                                    InterviewProjectGoals.review(
                                                            session,
                                                            pending,
                                                            history.path(history.size() - 1))))
                                        throw new RunFailureException("RUN_CHECKPOINT_INVALID");
                                    validated =
                                            validated.withAgent(
                                                    validated
                                                            .agent()
                                                            .withGoalReview(
                                                                    pending.answeredCount(),
                                                                    review));
                                }
                                if (cp.has(OrderFollowUpPolicy.CHECKPOINT)) {
                                    var goals =
                                            json.treeToValue(
                                                    cp.path(OrderFollowUpPolicy.CHECKPOINT),
                                                    InterviewFollowUpGoals.class);
                                    validated =
                                            validated.withAgent(
                                                    validated
                                                            .agent()
                                                            .withFollowUpGoals(
                                                                    pending.answeredCount(),
                                                                    new InterviewFollowUpGoals(
                                                                            goals.goals(),
                                                                            selected)));
                                }
                                if (envelope == null) return validated;
                                var frozen =
                                        json.treeToValue(
                                                material, MaterialDecisionHandoff.Frozen.class);
                                var review =
                                        MaterialDecisionHandoff.review(
                                                frozen,
                                                envelope.path("materialCheck"),
                                                pending.turns().getLast().content(),
                                                pending.answeredCount(),
                                                pending.finalRound());
                                if (selected != null
                                        && review.status() == InterviewMaterialReview.Status.ASK
                                        && !OrderFollowUpPolicy.Objective.ACK_ORDER
                                                .name()
                                                .equals(selected))
                                    review =
                                            new InterviewMaterialReview(
                                                    review.finding(),
                                                    InterviewMaterialReview.Status.DEFER,
                                                    null,
                                                    null);
                                return validated.withAgent(
                                        validated
                                                .agent()
                                                .withMaterialReview(
                                                        pending.answeredCount(), review));
                            });
        } catch (InterviewReviewRejected ex) {
            log.warn(
                    "run.validation_rejected runId={} attemptId={} epoch={} phase=VALIDATE"
                            + " code=MODEL_OUTPUT_INVALID reason={} fieldPath={} repaired={} detail={}",
                    c.id(),
                    trace.attemptId,
                    c.epoch(),
                    ex.reason(),
                    ex.fieldPath(),
                    cp.path("repaired").asBoolean(),
                    ex.detailCode());
            // 仅允许一次业务输出修正，并复用既有材料和回执；其他故障不走此分支。
            if (cp.path("repaired").asBoolean())
                throw new RunFailureException("MODEL_OUTPUT_INVALID");
            cp.put("repaired", true).put("stage", "MODEL");
            ((ArrayNode) cp.path("messages"))
                    .add(
                            json.createObjectNode()
                                    .put("role", "user")
                                    .put(
                                            "content",
                                            pending != null
                                                            && "FIXED"
                                                                    .equals(
                                                                            store.get(
                                                                                            c
                                                                                                    .owner(),
                                                                                            c.id())
                                                                                    .route())
                                                    ? model.fixedRepairPrompt(ex)
                                                    : model.finalRepairPrompt(
                                                                    ex,
                                                                    material.isObject(),
                                                                    pending,
                                                                    context,
                                                                    cp.path("evidenceReview"),
                                                                    cp.has("evidenceDirectory"),
                                                                    cp.get("followUpTarget"),
                                                                    factPlan != null)
                                                            + model.answerSources(
                                                                    cp, session, pending)
                                                            + (factPlan == null
                                                                    ? model.practiceTask(
                                                                            cp, session, pending,
                                                                            context)
                                                                    : factPlan.repairPrompt())));
            store.repair(c, cp.toString());
            log.info(
                    "run.repair_scheduled runId={} attemptId={} epoch={} phase=VALIDATE",
                    c.id(),
                    trace.attemptId,
                    c.epoch());
            return false;
        }
        List<KnowledgeSnapshot.Reference> sources =
                json.convertValue(cp.path("sources"), new TypeReference<>() {});
        if (pending != null && candidate.agent() != null)
            candidate =
                    candidate.withAgent(
                            candidate
                                    .agent()
                                    .withKnowledgeSources(pending.answeredCount(), sources));
        if (candidate.agent() != null && cp.has("memoryUses"))
            candidate =
                    candidate.withAgent(
                            candidate
                                    .agent()
                                    .withMemoryReferences(
                                            json.convertValue(
                                                    cp.path("memoryUses"),
                                                    new TypeReference<>() {})));
        trace.phase = "COMMIT";
        var completed = candidate;
        telemetry.observe(
                Stage.COMMIT,
                () -> {
                    commit(c, completed, opening);
                    return null;
                });
        if (cp.has("factPlan")) {
            var plan = cp.path("factPlan");
            var evaluation = completed.agent().evaluations().getLast();
            // 仅统计已提交决策，区分路由强制和主动换题，不记录回答、主体或模型自由文本。
            log.info(
                    "run.fact_decision routing={} action={} candidates={} target={} budget={}",
                    plan.path("routing").asString(),
                    evaluation.decision().action(),
                    plan.path("candidates").size(),
                    evaluation.followUpGoals().selectedGoalId(),
                    plan.path("followUpBudget").asInt());
        }
        return true;
    }

    void commit(InterviewRunStore.Claim claim, InterviewSession candidate, boolean opening) {
        for (int attempt = 0; ; attempt++) {
            if (Thread.currentThread().isInterrupted()) throw new RunFailureException("RUN_FENCED");
            try {
                store.commit(claim, candidate, opening);
                return;
            } catch (PessimisticLockingFailureException ex) {
                // 通常由 store.commit 独立开启事务；若已加入外层事务，此处不能安全重启。
                if (attempt >= MAX_COMMIT_RETRIES
                        || TransactionSynchronizationManager.isActualTransactionActive()) throw ex;
                log.warn(
                        "run.commit_retry runId={} epoch={} retry={} exceptionType={}",
                        claim.id(),
                        claim.epoch(),
                        attempt + 1,
                        ex.getClass().getName());
                LockSupport.parkNanos(
                        TimeUnit.MILLISECONDS.toNanos(COMMIT_RETRY_DELAY_MILLIS * (attempt + 1)));
                // 下一次提交仍须重新核对 epoch、租约、取消状态与原始截止时间。
            }
        }
    }
}
