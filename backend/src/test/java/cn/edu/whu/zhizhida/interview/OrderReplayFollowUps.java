package cn.edu.whu.zhizhida.interview;

import java.util.EnumSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/** Associates a submitted question with the facts the frozen second answer actually contains. */
final class OrderReplayFollowUps {
    enum Target {
        REDIS_AND_DATABASE_WRITE_ORDER,
        ACK_ORDER,
        CACHE_OR_TRANSACTION_FAILURE,
        AFTER_COMMIT_REDELIVERY,
        CONCURRENT_DEDUPLICATION
    }

    private static final Pattern OTHER_FACTS =
            Pattern.compile(
                    "你本人|本人(?:实现|负责|设计)|你自己|谁负责|你.{0,5}(?:负责|改了哪|个人贡献)"
                            + "|业务(?:场景|量级|约束)|数据量|并发量|QPS|压测");
    private static final Pattern ORDER_WRITE =
            Pattern.compile("订单.{0,4}(?:写入|更新|提交|落库)|(?:更新|写入|提交)订单|数据库|事务");
    private static final Pattern TIMING =
            Pattern.compile("顺序|时序|何时|什么时候|哪个时点|哪一步|先后|先.{1,30}(?:再|还是|后)|之前|之后");
    private static final Pattern ACK = Pattern.compile("ACK|回执|消息确认|确认消息|确认时机");
    private static final Pattern ACK_FAILURE =
            Pattern.compile(
                    "(?:ACK|确认|回执).{0,10}(?:丢失|失败|没发出|未送达|未收到)|(?:没收到|未收到).{0,6}(?:ACK|确认|回执)");
    private static final Pattern CACHE_OR_TRANSACTION_FAILURE =
            Pattern.compile(
                    "(?:REDIS|缓存|去重键).{0,18}(?:过期|不可用|宕机|异常|失败)|(?:订单更新|业务写入|数据库事务|事务提交).{0,8}(?:失败|回滚|异常)");
    private static final Pattern A_MISSING_FACTS =
            Pattern.compile("失效时间|设置.{0,3}TTL|用什么命令|LUA|REDIS.{0,5}(?:原子|高可用)|验证|实验|测试|演练|版本");
    private static final Pattern COMMITTED =
            Pattern.compile("已(?:经)?提交|提交(?:成功|后)|已(?:经)?落库|落库后|订单已(?:经)?(?:更新|写入)");
    private static final Pattern REDELIVERY =
            Pattern.compile(
                    "重投|重发|重复(?:投递|消费|执行|处理|更新|写入)|收到(?:同一|相同)(?:条|个)?消息|再次收到|再次(?:写入|更新|消费)|只(?:会)?(?:写入|更新)一次");
    private static final Pattern BEHAVIOR =
            Pattern.compile("(?:如何|怎样|怎么|是否|能否|会不会|还会|会怎样|怎么办)|怎么做|会发生什么|如何处理");
    private static final Pattern VERIFY_ONCE = Pattern.compile("验证|复现|模拟|测试|观察");
    private static final Pattern B_MISSING_FACTS =
            Pattern.compile(
                    "压测|压测量|百分比|比例|时延|样本数|做过几次|(?:提交前|尚未提交).{0,12}(?:失败|宕机|崩溃|退出|回滚)"
                            + "|要先(?:确认|ACK)|(?:ACK|确认消息)(?:要|应)?(?:何时|什么时候|在哪|在什么时点)|哪个版本"
                            + "|(?:REDIS|缓存|去重键).{0,12}(?:何时删除|什么时候删除|怎么设置过期|多久过期)");
    private static final Pattern RECOVERY_ACK_MISSED =
            Pattern.compile(
                    "(?:ACK|确认|回执).{0,10}(?:没发出去|未发出|未到达|未达|丢了)"
                            + "|(?:未(?:能)?|没(?:来得及)?)(?:发出|发送|收到).{0,8}(?:ACK|确认|回执)"
                            + "|(?:ACK|确认).{0,6}前.{0,12}(?:宕机|崩溃|退出)");
    private static final Pattern RECOVERY_WRITE_COMMITTED = Pattern.compile("成功提交|已(?:经)?落盘");
    private static final Pattern RECOVERY_REDELIVERY = Pattern.compile("再次投递|(?:再次|重新)投递同一条消息");
    private static final Pattern TEST_EVIDENCE =
            Pattern.compile("用例|故障注入|测试步骤|有(?:哪些|什么)指标|如何(?:证明|排查)|怎么(?:证明|排查)");

    private OrderReplayFollowUps() {}

    // Only the v3 development card covers competing inserts. Do not change v1/v2 eligibility.
    static Set<Target> concurrentTargets(String question) {
        String text = question.toUpperCase(Locale.ROOT);
        if (OTHER_FACTS.matcher(text).find()
                || B_MISSING_FACTS.matcher(text).find()
                || ACK_FAILURE.matcher(text).find()
                || RECOVERY_ACK_MISSED.matcher(text).find()
                || VERIFY_ONCE.matcher(text).find()
                || TEST_EVIDENCE.matcher(text).find()) return Set.of();
        return text.matches("(?s).*(并发|同时|竞态|争抢|竞争|唯一|冲突|重复键).*")
                        && text.matches("(?s).*(去重|订单|消息|重复更新|幂等|防重).*")
                ? Set.of(Target.CONCURRENT_DEDUPLICATION)
                : Set.of();
    }

    static Set<Target> targets(String branch, String question) {
        String text = question.toUpperCase(Locale.ROOT);
        if (OTHER_FACTS.matcher(text).find()) return Set.of();
        if (branch.equals("A")) {
            if (A_MISSING_FACTS.matcher(text).find()) return Set.of();
            var targets = EnumSet.noneOf(Target.class);
            boolean order = ORDER_WRITE.matcher(text).find() && TIMING.matcher(text).find();
            if (order && text.contains("REDIS")) targets.add(Target.REDIS_AND_DATABASE_WRITE_ORDER);
            if (order && ACK.matcher(text).find()) targets.add(Target.ACK_ORDER);
            if (CACHE_OR_TRANSACTION_FAILURE.matcher(text).find() && BEHAVIOR.matcher(text).find())
                targets.add(Target.CACHE_OR_TRANSACTION_FAILURE);
            if (aboutRedelivery(text) && COMMITTED.matcher(text).find())
                targets.add(Target.AFTER_COMMIT_REDELIVERY);
            return targets;
        }
        if (!branch.equals("B") && !branch.equals("B_PARAPHRASE")) return Set.of();

        boolean matchesKnownFailure =
                (COMMITTED.matcher(text).find() && ACK_FAILURE.matcher(text).find())
                        || VERIFY_ONCE.matcher(text).find();
        return aboutRedelivery(text) && matchesKnownFailure && !B_MISSING_FACTS.matcher(text).find()
                ? Set.of(Target.AFTER_COMMIT_REDELIVERY)
                : Set.of();
    }

    private static boolean aboutRedelivery(String text) {
        return REDELIVERY.matcher(text).find() && BEHAVIOR.matcher(text).find();
    }

    static boolean asksAfterCommitRecovery(String question) {
        String text = question.toUpperCase(Locale.ROOT);
        boolean redelivery =
                REDELIVERY.matcher(text).find() || RECOVERY_REDELIVERY.matcher(text).find();
        boolean committed =
                COMMITTED.matcher(text).find() || RECOVERY_WRITE_COMMITTED.matcher(text).find();
        boolean missed =
                ACK_FAILURE.matcher(text).find() || RECOVERY_ACK_MISSED.matcher(text).find();
        return redelivery
                && committed
                && missed
                && BEHAVIOR.matcher(text).find()
                && !OTHER_FACTS.matcher(text).find()
                && !B_MISSING_FACTS.matcher(text).find()
                && !VERIFY_ONCE.matcher(text).find()
                && !TEST_EVIDENCE.matcher(text).find();
    }
}
