package cn.edu.whu.zhizhida.interview.execution;

import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@Configuration(proxyBeanMethods = false)
@ConditionalOnExpression(
        "${interview.shadow-review.enabled:false} and ${interview.runs.worker-enabled:true}")
class ShadowReviewScheduling {
    @Bean(defaultCandidate = false)
    ThreadPoolTaskScheduler shadowReviewScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setThreadNamePrefix("interview-shadow-");
        return scheduler;
    }

    @Bean
    Poller shadowReviewPoller(InterviewShadowReviews reviews) {
        return new Poller(reviews);
    }

    record Poller(InterviewShadowReviews reviews) {
        @Scheduled(
                scheduler = "shadowReviewScheduler",
                fixedDelayString = "${interview.shadow-review.interval-ms:2000}")
        public void poll() {
            reviews.processNext();
        }
    }
}
