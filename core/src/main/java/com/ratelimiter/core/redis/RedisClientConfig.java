package com.ratelimiter.core.redis;

import org.springframework.boot.data.redis.autoconfigure.LettuceClientOptionsBuilderCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Tunes the Lettuce Redis client that Spring Boot configures (host, port and timeouts still come
 * from application.yaml).
 */
@Configuration(proxyBeanMethods = false)
public class RedisClientConfig {

    /**
     * Lettuce reads every reply on one shared connection, on one I/O thread. By default the code
     * that follows a Redis call (JSON parsing, the rate-limit decision, building the response) runs
     * on that same thread, so the one thread becomes the throughput ceiling for the whole service.
     * With this option Lettuce hands each reply to its own pool of threads instead (one per CPU
     * core by default) and the I/O thread goes straight back to reading.
     */
    @Bean
    LettuceClientOptionsBuilderCustomizer publishRepliesOffTheIoThread() {
        return builder -> builder.publishOnScheduler(true);
    }
}
