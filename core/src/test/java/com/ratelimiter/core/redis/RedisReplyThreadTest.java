package com.ratelimiter.core.redis;

import com.ratelimiter.core.CoreTestApplication;
import com.ratelimiter.core.RedisContainerConfig;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;

import java.time.Duration;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Code that runs after a Redis reply must not run on Lettuce's single I/O thread. That thread
 * reads every reply on the one shared connection, so any work done on it (JSON parsing, the rate
 * limit decision, ...) queues up every other request. In a load test this one thread sat at 95% CPU
 * while the 12 web threads idled, and capped throughput at about 775 requests/s.
 */
@SpringBootTest(classes = CoreTestApplication.class)
@Import(RedisContainerConfig.class)
class RedisReplyThreadTest {

    private static final String LETTUCE_IO_THREAD = "lettuce-nioEventLoop";

    @Autowired
    private ReactiveStringRedisTemplate redis;

    @Autowired
    private LuaScriptExecutor executor;

    @Test
    void aPlainReadContinuesOffTheLettuceIoThread() {
        String key = "test:thread:" + UUID.randomUUID();
        redis.opsForValue().set(key, "v", Duration.ofSeconds(30)).block(Duration.ofSeconds(10));

        String threadName = redis.opsForValue().get(key)
                .map(value -> Thread.currentThread().getName())
                .block(Duration.ofSeconds(10));

        assertThat(threadName).isNotNull().doesNotStartWith(LETTUCE_IO_THREAD);
    }

    @Test
    void aScriptCallContinuesOffTheLettuceIoThread() {
        RedisScript<List<Long>> script = LuaScripts.load("lua/fixed_window.lua");
        String key = "test:thread:script:" + UUID.randomUUID();

        String threadName = executor.execute(script, List.of(key), List.of("5", "60"))
                .map(reply -> Thread.currentThread().getName())
                .block(Duration.ofSeconds(10));

        assertThat(threadName).isNotNull().doesNotStartWith(LETTUCE_IO_THREAD);
    }
}
