package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.common.ErrorCode;
import cn.edu.whu.zhizhida.common.ResourceNotFoundException;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.common.UserInputException;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeMaterialAnalysisView;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeMaterialAnalysisView.Scope;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import cn.edu.whu.zhizhida.quota.AiRequestQuota;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;

/** 仅分析已显式选中的资料对。源权限、选中版本和配额均在调用模型前检查。 */
@Service
public class KnowledgeMaterialAnalysis implements InterviewMaterialAnalysisAccess {
    private final JdbcTemplate jdbc;
    private final KnowledgeRepository documents;
    private final TransactionTemplate tx;
    private final ObjectMapper json;
    private final KnowledgeMaterialAnalysisModel model;
    private final AiRequestQuota quota;
    private final boolean enabled;

    public KnowledgeMaterialAnalysis(
            JdbcTemplate jdbc,
            KnowledgeRepository documents,
            TransactionTemplate tx,
            ObjectMapper json,
            KnowledgeMaterialAnalysisModel model,
            AiRequestQuota quota,
            @Value("${knowledge.material-analysis.enabled:false}") boolean enabled) {
        this.jdbc = jdbc;
        this.documents = documents;
        this.tx = tx;
        this.json = json;
        this.model = model;
        this.quota = quota;
        this.enabled = enabled && model.available();
    }

    private record Version(String id, int version, String hash) {}

    private record Pair(long owner, String left, String right) {}

    private record Output(Scope scope, List<Finding> findings) {}

    private record Job(
            String id,
            long owner,
            Version left,
            Version right,
            String profile,
            String policy,
            String model,
            String status,
            String failure,
            String usage,
            Long tokens,
            Long elapsed,
            String output) {}

    private record Input(KnowledgeMaterialAnalysisModel.Input data, Scope scope) {}

    private static Version version(ResultSet row, String side) throws SQLException {
        return new Version(
                row.getString(side + "_id"),
                row.getInt(side + "_version"),
                row.getString(side + "_hash"));
    }

    private List<Job> jobs(String condition, Object... args) {
        return jdbc.query(
                "SELECT * FROM knowledge_material_analyses WHERE " + condition,
                (row, number) ->
                        new Job(
                                row.getString("id"),
                                row.getLong("owner_id"),
                                version(row, "left"),
                                version(row, "right"),
                                row.getString("profile_hash"),
                                row.getString("policy_version"),
                                row.getString("model_name"),
                                row.getString("status"),
                                row.getString("failure_code"),
                                row.getString("usage_status"),
                                row.getObject("total_tokens", Long.class),
                                row.getObject("elapsed_ms", Long.class),
                                row.getString("output_json")),
                args);
    }

    public KnowledgeMaterialAnalysisView request(
            long owner, KnowledgeMaterialAnalysisView.Request request) {
        if (!enabled) throw new BusinessException(ErrorCode.SERVICE_UNAVAILABLE, "资料分析当前未启用");
        if (request.leftDocumentId().equals(request.rightDocumentId()))
            throw new UserInputException("请选择同一主题下的两份不同资料");
        String id =
                tx.execute(
                        status ->
                                enroll(
                                        new Pair(
                                                owner,
                                                request.leftDocumentId(),
                                                request.rightDocumentId())));
        if (id == null) throw new ResourceNotFoundException("找不到所选资料");
        return result(owner, id);
    }

    public KnowledgeMaterialAnalysisView result(long owner, String id) {
        var results = jobs("id=? AND owner_id=?", id, owner);
        if (results.isEmpty()) throw new ResourceNotFoundException("找不到资料分析");
        var job = results.getFirst();
        var data = job.output() == null ? null : json.readValue(job.output(), Output.class);
        return new KnowledgeMaterialAnalysisView(
                job.id(),
                job.status(),
                job.left().id(),
                job.left().version(),
                job.right().id(),
                job.right().version(),
                job.policy(),
                job.model(),
                job.failure(),
                job.usage(),
                job.tokens(),
                job.elapsed(),
                data == null ? null : data.scope(),
                data == null ? List.of() : data.findings());
    }

    @Override
    public List<Finding> find(long owner, List<KnowledgeSnapshot> snapshots) {
        if (!enabled || snapshots.size() < 2) return List.of();
        var versions =
                snapshots.stream().sorted(Comparator.comparing(KnowledgeSnapshot::id)).toList();
        String profile = model.profile();
        var ids = new ArrayList<String>();
        for (int left = 0; left < versions.size(); left++) {
            for (int right = left + 1; right < versions.size(); right++) {
                var a = versions.get(left);
                var b = versions.get(right);
                ids.add(
                        identity(
                                owner,
                                new Version(a.id(), a.version(), a.sha256()),
                                new Version(b.id(), b.version(), b.sha256()),
                                profile));
            }
        }
        // 两侧归档的外键随源资料删除级联，查询也只命中本场显式选中的版本与正文哈希。
        var args = new ArrayList<Object>();
        args.add(owner);
        args.addAll(ids);
        String placeholders = String.join(",", Collections.nCopies(ids.size(), "?"));
        return jobs(
                        "owner_id=? AND status='READY' AND id IN ("
                                + placeholders
                                + ") ORDER BY id",
                        args.toArray())
                .stream()
                .flatMap(job -> json.readValue(job.output(), Output.class).findings().stream())
                .toList();
    }

    /** 队列领取用原子状态比较，重启后只标记发送未确认，不再次调用模型。 */
    public boolean processNext() {
        if (!enabled) return false;
        jdbc.update(
                """
UPDATE knowledge_material_analyses SET status='UNREVIEWED',failure_code='SEND_UNCONFIRMED'
WHERE status='SENDING' AND started_at < TIMESTAMPADD(SECOND,-90,CURRENT_TIMESTAMP(6))
""");
        enrollUpdatedPair();
        var pending = jobs("status='PENDING' ORDER BY queued_at,id LIMIT 1");
        if (pending.isEmpty()) return false;
        var job = pending.getFirst();
        Input input;
        try {
            input = tx.execute(status -> claim(job));
        } catch (BusinessException denied) {
            skip(job, "ADMISSION_DENIED");
            return true;
        }
        if (input == null) return true;
        var reply = model.analyze(job.id(), input.data());
        tx.executeWithoutResult(
                status -> {
                    if (!owned(job)) return;
                    var output =
                            json.writeValueAsString(new Output(input.scope(), reply.findings()));
                    jdbc.update(
                            """
UPDATE knowledge_material_analyses
SET status=?,failure_code=?,usage_status=?,total_tokens=?,output_json=?,
    elapsed_ms=TIMESTAMPDIFF(MICROSECOND,started_at,CURRENT_TIMESTAMP(6)) DIV 1000
WHERE id=? AND status='SENDING'
""",
                            reply.failure() == null ? "READY" : "UNREVIEWED",
                            reply.failure(),
                            reply.usageStatus(),
                            reply.totalTokens(),
                            output,
                            job.id());
                });
        return true;
    }

    private Input claim(Job job) {
        if (!owned(job)) return null;
        if (!model.profile().equals(job.profile())) {
            skip(job, "CONFIG_CHANGED");
            return null;
        }
        var left = archived(job.owner(), job.left());
        var right = archived(job.owner(), job.right());
        if (left == null || right == null) {
            skip(job, "SOURCE_CHANGED");
            return null;
        }
        var leftChunks = evidence(left);
        var rightChunks = evidence(right);
        if (leftChunks.isEmpty() || rightChunks.isEmpty()) {
            skip(job, "NO_EVIDENCE");
            return null;
        }
        if (jdbc.update(
                        """
                        UPDATE knowledge_material_analyses
                        SET status='SENDING',usage_status='UNKNOWN',started_at=CURRENT_TIMESTAMP(6)
                        WHERE id=? AND status='PENDING'
                        """,
                        job.id())
                != 1) return null;
        quota.reserveRunAttempt();
        var data =
                new KnowledgeMaterialAnalysisModel.Input(
                        document(left, leftChunks), document(right, rightChunks));
        var scope =
                new Scope(
                        data.left().excerpts().size(),
                        leftChunks.size(),
                        data.right().excerpts().size(),
                        rightChunks.size());
        return new Input(data, scope);
    }

    private boolean owned(Job job) {
        return documents
                        .ownedIds(job.owner(), List.of(job.left().id(), job.right().id()), true)
                        .size()
                == 2;
    }

    private KnowledgeDocument archived(long owner, Version source) {
        return documents
                .version(owner, source.id(), source.version())
                .filter(doc -> Sha256.hex(doc.content()).equals(source.hash()))
                .orElse(null);
    }

    private static List<KnowledgeDocument.Chunk> evidence(KnowledgeDocument source) {
        return source.chunks().stream().filter(KnowledgeText::isEvidence).toList();
    }

    private static KnowledgeMaterialAnalysisModel.Document document(
            KnowledgeDocument doc, List<KnowledgeDocument.Chunk> chunks) {
        var excerpts =
                chunks.stream()
                        .limit(KnowledgeMaterialAnalysisModel.MAX_CHUNKS)
                        .map(
                                chunk ->
                                        new KnowledgeMaterialAnalysisModel.Excerpt(
                                                chunk.id(), chunk.content()))
                        .toList();
        return new KnowledgeMaterialAnalysisModel.Document(
                doc.id(), doc.version(), doc.title(), excerpts);
    }

    private void skip(Job job, String reason) {
        jdbc.update(
                "UPDATE knowledge_material_analyses SET status='UNREVIEWED',failure_code=? WHERE"
                        + " id=? AND status='PENDING'",
                reason,
                job.id());
    }

    private void enrollUpdatedPair() {
        // 显式比较过的资料对才持续跟踪。轮询合并两次扫描之间连续发生的修改，只登记当前版本组合。
        var pairs =
                jdbc.query(
                        """
SELECT DISTINCT m.owner_id,m.left_id,m.right_id
FROM knowledge_material_analyses m
JOIN knowledge_documents l ON l.id=m.left_id AND l.user_id=m.owner_id
JOIN knowledge_documents r ON r.id=m.right_id AND r.user_id=m.owner_id
LEFT JOIN knowledge_material_analyses known ON known.owner_id=m.owner_id AND known.left_id=m.left_id
    AND known.right_id=m.right_id AND known.left_version=l.version AND known.right_version=r.version
WHERE known.id IS NULL
ORDER BY m.owner_id,m.left_id,m.right_id LIMIT 1
""",
                        (row, number) ->
                                new Pair(row.getLong(1), row.getString(2), row.getString(3)));
        if (!pairs.isEmpty()) tx.executeWithoutResult(status -> enroll(pairs.getFirst()));
    }

    private String enroll(Pair pair) {
        var current =
                jdbc.query(
                        """
SELECT id,version,SHA2(content,256) AS content_hash
FROM knowledge_documents WHERE user_id=? AND id IN (?,?) ORDER BY id FOR SHARE
""",
                        (row, number) ->
                                new Version(row.getString(1), row.getInt(2), row.getString(3)),
                        pair.owner(),
                        pair.left(),
                        pair.right());
        if (current.size() != 2) return null;
        var left = current.getFirst();
        var right = current.getLast();
        String profile = model.profile();
        String id = identity(pair.owner(), left, right, profile);
        jdbc.update(
                """
INSERT INTO knowledge_material_analyses
    (id,owner_id,left_id,left_version,left_hash,right_id,right_version,right_hash,policy_version,profile_hash,model_name)
VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id
""",
                id,
                pair.owner(),
                left.id(),
                left.version(),
                left.hash(),
                right.id(),
                right.version(),
                right.hash(),
                KnowledgeMaterialAnalysisModel.POLICY,
                profile,
                model.modelName());
        return id;
    }

    private static String identity(long owner, Version left, Version right, String profile) {
        return Sha256.hex(
                String.join(
                        "\n",
                        Long.toString(owner),
                        left.id(),
                        Integer.toString(left.version()),
                        left.hash(),
                        right.id(),
                        Integer.toString(right.version()),
                        right.hash(),
                        profile));
    }
}
