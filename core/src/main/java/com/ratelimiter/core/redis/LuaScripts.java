package com.ratelimiter.core.redis;

import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Loads the Lua scripts the algorithms run.
 *
 * <p>The script text is read from the classpath once, here, and kept as fixed text. Do not use
 * {@code DefaultRedisScript.setLocation(...)} instead: it keeps the file as a resource, and every
 * call that needs the script's SHA first asks the resource whether it was modified. For a classpath
 * resource that is a classpath search on every request, and in a load-test profile it took about 15%
 * of the Redis client thread's time.
 */
public final class LuaScripts {

    private LuaScripts() {
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    public static RedisScript<List<Long>> load(String classpathLocation) {
        String text;
        try {
            text = new ClassPathResource(classpathLocation).getContentAsString(StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new UncheckedIOException("Cannot read Lua script " + classpathLocation, e);
        }
        DefaultRedisScript<List<Long>> script = new DefaultRedisScript<>();
        script.setScriptText(text);
        script.setResultType((Class) List.class);
        return script;
    }
}
