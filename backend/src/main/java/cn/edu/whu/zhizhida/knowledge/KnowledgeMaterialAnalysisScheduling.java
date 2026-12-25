package cn.edu.whu.zhizhida.knowledge;

import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@Configuration(proxyBeanMethods = false)
@ConditionalOnExpression(
        "${knowledge.material-analysis.enabled:false} and"
                + " ${knowledge.material-analysis.worker-enabled:true}")
class KnowledgeMaterialAnalysisScheduling {
    @Bean(defaultCandidate = false)
    ThreadPoolTaskScheduler materialAnalysisScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setThreadNamePrefix("knowledge-material-analysis-");
        return scheduler;
    }

    @Bean
    MaterialPoller materialAnalysisPoller(KnowledgeMaterialAnalysis analysis) {
        return new MaterialPoller(analysis);
    }

    record MaterialPoller(KnowledgeMaterialAnalysis analysis) {
        @Scheduled(
                scheduler = "materialAnalysisScheduler",
                fixedDelayString = "${knowledge.material-analysis.poll-ms:3000}")
        public void poll() {
            analysis.processNext();
        }
    }
}
