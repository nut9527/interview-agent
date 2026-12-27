package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.common.StructuredOutput;
import cn.edu.whu.zhizhida.common.UpstreamServiceException;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment.Dimension;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy.ProbeConflict;

/** 评价内容未通过校验，可进入有限输出修正；供应商通信及持久化故障不属于此类。 */
public final class InterviewReviewRejected extends UpstreamServiceException {
    private final StructuredOutput.RejectionReason reason;
    private final String fieldPath;
    private final String targetedConstraint;
    private final Detail detail;

    /** 诊断只用服务端枚举。不能从模型字段名、引文或异常文本推断原因。 */
    enum Detail {
        UNSPECIFIED,
        DUPLICATE_DIMENSION,
        GOAL_EVIDENCE,
        FACT_SHAPE,
        FACT_VALUE,
        FACT_CITATION,
        FACT_EVIDENCE,
        FACT_TARGET,
        FACT_TARGET_LOCATION,
        FACT_TARGET_ACTION,
        FACT_TARGET_MISSING,
        EVIDENCE_SOURCE,
        BOUND_EVIDENCE,
        CONTRAST,
        BOUNDARY_EVIDENCE,
        QUESTION_PUNCTUATION,
        BOUNDARY_FIELDS,
        BOUNDARY_GOAL,
        BOUNDARY_SUBJECT,
        BOUNDARY_PREDICATE,
        BOUNDARY_CONDITION,
        BOUNDARY_CONCLUSION,
        CLAIM_SELECTION,
        UNRESOLVED_ASSESSMENT,
        ANSWER_CITATION,
        PROBE_CONFLICT
    }

    static final String UNRESOLVED_ASSESSMENT_REPAIR =
            "本轮 ACTION 对 %s 缺少可支撑确定结论的检查。逐项核对 evidenceReview，未检查或检查为 INSUFFICIENT 的维度在 "
                    + "assessment.items 和 assessment.detail.items 中使用 status=NOT_OBSERVED、claimStatus=INSUFFICIENT，"
                    + "清空对应的 quotes 或 citations，详细项使用 majorCorrection=false；claimText 和 limitation 说明仍待核实的事实。";
    static final String CURRENT_ANSWER_REPAIR =
            "回答引文必须逐字取自本轮最新回答。使用当前 sourceKey=answer 的 anchorId；较早轮次的原文不可用作本轮评价引文。";
    static final String PROBE_REPAIR =
            "按下一问要核实的事实，从当前可用策略 allowedProbes=%s 逐字选一个 probe。保持 probe、intent 和 nextQuestion 一致。";
    static final String DUPLICATE_DIMENSION_REPAIR =
            "checks[%d] 和 checks[%d] 重复使用 %s。每个维度最多出现一次。"
                    + "重新核对整个 checks 数组，每个重复维度只保留一项最关键且有依据的检查，其他合法维度可保留。"
                    + "有技术矛盾时选一处，保留 TECHNICAL_CORRECTNESS、CONTRADICTED、最新回答和独立资料的两侧逐字引文。"
                    + "不要合并不同事实、改换维度或另列自述。依据不足时保留 INSUFFICIENT 和空 evidence。";

    public InterviewReviewRejected(String reason) {
        this(reason, StructuredOutput.RejectionReason.SEMANTIC_MISMATCH, "$");
    }

    InterviewReviewRejected(StructuredOutput.FieldValidationException rejected) {
        this(rejected.getMessage(), rejected.reason(), rejected.fieldPath());
    }

    InterviewReviewRejected(
            String message, StructuredOutput.RejectionReason reason, String fieldPath) {
        this(message, reason, fieldPath, Detail.UNSPECIFIED, null);
    }

    private InterviewReviewRejected(
            String message,
            StructuredOutput.RejectionReason reason,
            String fieldPath,
            Detail detail,
            String targetedConstraint) {
        super(message);
        this.reason = reason;
        this.fieldPath = StructuredOutput.diagnosticField(fieldPath);
        this.detail = detail;
        this.targetedConstraint = targetedConstraint;
    }

    public static InterviewReviewRejected unresolvedAssessment(Dimension dimension) {
        return new InterviewReviewRejected(
                "最终评价不能推翻已核对的证据状态或将待核对维度改为确定结论",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "assessment",
                Detail.UNRESOLVED_ASSESSMENT,
                UNRESOLVED_ASSESSMENT_REPAIR.formatted(dimension.name()));
    }

    public static InterviewReviewRejected duplicateDimension(
            Dimension dimension, int first, int repeated) {
        return new InterviewReviewRejected(
                "证据检查维度重复",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "checks",
                Detail.DUPLICATE_DIMENSION,
                DUPLICATE_DIMENSION_REPAIR.formatted(first, repeated, dimension.name()));
    }

    static InterviewReviewRejected invalidFact(Detail detail) {
        return new InterviewReviewRejected(
                "事实范围或本轮引文不合法",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "fact",
                detail,
                switch (detail) {
                    case FACT_SHAPE ->
                            "仅 COMPLETE 在根层提供 fact，按完整结构输出，correction 必须是布尔值。没有适用关系才写 null。";
                    case FACT_VALUE -> "按 relation 逐字选择对应的 value。先确定参照对象，再判断顺序、边界或版本，未交代写 UNKNOWN。";
                    case FACT_CITATION -> "fact 必须使用 evidenceId=E1，quote 逐字摘录本轮唯一连续原文，包含原标点。";
                    case FACT_EVIDENCE ->
                            "已知 value 的 fact.quote 必须是本轮 checks 中某条 E1 引文的连续子串，不能拼接引文或引用历史。";
                    default -> throw new IllegalArgumentException();
                });
    }

    static InterviewReviewRejected invalidTarget(Detail detail) {
        return new InterviewReviewRejected(
                "追问目标不在本轮候选内",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "targetId",
                detail,
                switch (detail) {
                    case FACT_TARGET_LOCATION ->
                            "targetId 只能出现一次，和 result 同层，禁止在 result 或 agentDecision 内重复声明。";
                    case FACT_TARGET_ACTION ->
                            "ADVANCE 或 FINISH 必须省略 targetId。只能在路由允许且选择 FOLLOW_UP 时指定目标。";
                    case FACT_TARGET_MISSING -> "FOLLOW_UP 必须显式写出根层 targetId，即使候选只有一个也不能省略。";
                    case FACT_TARGET -> "targetId 必须是本轮 candidates 中的一个键，不得选择 filtered 中的目标。";
                    default -> throw new IllegalArgumentException();
                });
    }

    public static InterviewReviewRejected followUpGoalEvidence() {
        return new InterviewReviewRejected(
                "追问目标缺少本轮可核对原文",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "goalUpdates",
                Detail.GOAL_EVIDENCE,
                "COMPLETE 必须保留 goalUpdates 数组。每个 id 只能出现一次，每项仅含 id、status 和本轮唯一连续原文 quote。"
                        + "ACK_ORDER 的 status 从 AFTER_COMMIT、BEFORE_COMMIT、DISPUTED 中选择；"
                        + "其余项从 CLARIFIED、DISPUTED 中选择。若没有目标更新，返回空数组。");
    }

    public static InterviewReviewRejected actionEvidenceSource() {
        return new InterviewReviewRejected(
                "证据检查引文不在已提供来源中",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "checks",
                Detail.EVIDENCE_SOURCE,
                "checks 的 sourceId 必须从 answers、materialSections 或 assessmentSources 取完整 ID，"
                        + "不能代用 materialAnalysis 的 chunkId。无法定位原文时使用 INSUFFICIENT 和空 evidence，保留已有 goalUpdates。");
    }

    static InterviewReviewRejected boundEvidence() {
        return new InterviewReviewRejected(
                "短编号引文或证据组合无效",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "checks",
                Detail.BOUND_EVIDENCE,
                "evidence 每项只含 evidenceId 和该编号内唯一连续的 quote。确定判断须引用 E1；技术判断还须引用独立资料。"
                        + "没有对应原文时保留 INSUFFICIENT 和空 evidence。");
    }

    public static InterviewReviewRejected invalidContrast() {
        return new InterviewReviewRejected(
                "技术矛盾缺少双侧差异原文",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "checks",
                Detail.CONTRAST,
                "只有实现互斥才用 CONTRADICTED，并在该检查写 contrast.answer 和 contrast.rule，"
                        + "分别从首条回答和资料引文中逐字摘出不同的做法，各1至80字。"
                        + "实现一致但业务目标未验证时用 SUPPORTED。未交代做法时只引用适用资料作背景。");
    }

    static InterviewReviewRejected invalidBoundary() {
        return new InterviewReviewRejected(
                "追问所用的验证范围无效",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "checks",
                Detail.BOUNDARY_EVIDENCE,
                "boundary 只可用于同时有 E1 和资料依据的技术 SUPPORTED 检查。verified 必须是 E1 唯一连续原文，"
                        + "axis 只选 FAILURE、CONCURRENCY、CHANGE 或 TRADEOFF。无法确认就省略 boundary。");
    }

    static InterviewReviewRejected questionPlan(Detail detail, String constraint) {
        // 修复时可以重新选择允许的动作。不能把上次失败的字段类型强加给另一个分支。
        return new InterviewReviewRejected(
                "追问计划不满足单一情境要求",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "nextQuestion",
                detail,
                "上次边界题未通过。仅 FOLLOW_UP 且本轮目标为 TEST_BOUNDARY 时按以下约束重写 nextQuestion 对象："
                        + constraint
                        + "保留原风险方向，由服务端拼成问句。若允许并选择 ADVANCE，则写一个问句字符串，仅末尾写一个问号。");
    }

    static InterviewReviewRejected singleQuestion() {
        return new InterviewReviewRejected(
                "下一问必须是一个疑问句",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "nextQuestion",
                Detail.QUESTION_PUNCTUATION,
                "上次问句的问号数量或位置不对。重写 nextQuestion，只问一个事实，字符串仅末尾写一个问号。"
                        + "多问只保留能改变判断的一问，不要用逗号拼接。删去问号后的解释和附加任务。"
                        + "仅选 FOLLOW_UP 时遵守本轮 followUpTarget，选 ADVANCE 时围绕新能力提问。");
    }

    static InterviewReviewRejected boundClaims() {
        return new InterviewReviewRejected(
                "只能选用本轮已检查主张",
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "assessment",
                Detail.CLAIM_SELECTION,
                "result.claimIds 必须是 approvedClaims 中不重复的编号数组，无可用主张写 []。不要生成 assessment。");
    }

    static InterviewReviewRejected currentAnswerCitation(String message) {
        return new InterviewReviewRejected(
                message,
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "assessment",
                Detail.ANSWER_CITATION,
                CURRENT_ANSWER_REPAIR);
    }

    static InterviewReviewRejected probeConflict(ProbeConflict rejected) {
        return new InterviewReviewRejected(
                rejected.getMessage(),
                StructuredOutput.RejectionReason.SEMANTIC_MISMATCH,
                "agentDecision.probe",
                Detail.PROBE_CONFLICT,
                PROBE_REPAIR.formatted(rejected.allowedProbes()));
    }

    public StructuredOutput.RejectionReason reason() {
        return reason;
    }

    public String fieldPath() {
        return fieldPath;
    }

    public String detailCode() {
        return detail.name();
    }

    /** 修复指令只携带协议字段与固定约束，不反射任意异常内容或模型字段名。 */
    public String repairFeedback() {
        return tools.jackson.databind.node.JsonNodeFactory.instance
                .objectNode()
                .put("code", reason.name())
                .put("path", fieldPath)
                .put("constraint", repairConstraint())
                .toString();
    }

    private String repairConstraint() {
        if (targetedConstraint != null) return targetedConstraint;
        if (reason == StructuredOutput.RejectionReason.SEMANTIC_MISMATCH) {
            // 已审查的典型语义失败保留精确说明；其他原因仍由完整契约约束，不把动态文本带回提示。
            return switch (getMessage()) {
                case "观察与证据状态不一致", "证据不足的项不能标为已观察" ->
                        "OBSERVED 必须有合法引文且 claimStatus 不能为 INSUFFICIENT；其他状态使用空引文和 INSUFFICIENT。";
                case "引文偏移无效或拆开 emoji", "引文与指定偏移原文不一致" ->
                        "引文必须逐字等于固定原文 RAW_UTF16 半开区间，偏移不越界且不得拆开代理对。";
                case "anchor 引用结构无效，不能混用偏移协议",
                        "anchor 不属于本轮固定来源或版本",
                        "anchor 引文为空或超限",
                        "anchor 片段不含逐字引文",
                        "anchor 片段内引文不唯一，请提供更长引文",
                        "anchor 引文拆开 UTF-16 代理对" ->
                        "从本轮 citationAnchors 选择相同 sourceKey 的 anchorId 和片段内逐字唯一的 quote；重复时提供更长引文，禁止混用偏移或改写原文。";
                case "对照来源不在本场固定范围", "技术判断缺少独立的对照资料，不能仅依据回答自述" ->
                        "仅引用本轮固定目录；技术维度 OBSERVED 需要回答与对照资料引文，否则保持 NOT_OBSERVED。";
                case "最终评价不能将待核对维度改为确定结论", "重大纠错必须先完成反证检查", "重大纠错需要检索资料反证，回答自述不足以证明技术错误" ->
                        "遵守本轮 evidenceReview 的支持状态；证据不足保留 INSUFFICIENT，不输出 majorCorrection。";
                default ->
                        "完整输出必须满足本轮 allowedActions、allowedProbes、能力目标、证据引用和独立观察约束；focus 给出未重复的验证主张与期望证据；无法核实的内容保持未知。";
            };
        }
        return switch (reason) {
            case MISSING_FIELD -> "补齐该必需字段；字段类型及条件见服务端字段契约。";
            case TYPE_MISMATCH -> "使用字段契约声明的 JSON 类型和枚举；禁止将字符串、数字、布尔值互相转换。";
            case EMPTY_VALUE -> "该字段必须提供非空白文本。";
            case LIMIT_EXCEEDED -> "遵守字段契约中的 UTF16 文本上限和集合数量上限；引用仍须逐字匹配原文。";
            case INVALID_JSON -> "返回单个完整合法 JSON 对象，不含 Markdown 或额外文本。";
            default -> "使用字段契约允许的值；引用和动作还须满足本轮证据及路由约束。";
        };
    }
}
