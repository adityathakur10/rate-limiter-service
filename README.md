# Rate Limiter Service

A standalone rate-limiting service that other services call over HTTP. You register a tenant, define rules (for example "100 `POST /pay` requests per 60 seconds"), and your services ask the limiter `POST /v1/check` before handling a request. The answer is allow (`200`) or deny (`429`), along with the standard `X-RateLimit-*` headers.

Built with **Java 21**, **Spring Boot 4 (WebFlux)**, **Redis** for counters and caching, and **PostgreSQL** for tenants and rules.

## Features

- **Multi-tenant**: each tenant gets its own API key and its own set of rules.
- **Per-endpoint rules**: a limit and a time window for each endpoint and HTTP method.
- **Pluggable algorithms**: `fixed_window` (the default) and `sliding_window_log`, each run as an atomic Lua script in Redis. To add an algorithm, you add a new class; existing code stays as it is.
- **Fast hot path**: fully reactive, with tenants and rules cached in Redis.
- **Fail-open**: if Redis is down, requests are allowed and marked `degraded`, so the limiter never takes your service down with it.
- **Cache invalidation**: editing or deleting a rule clears that tenant's cached rules right away.

## Architecture

```mermaid
flowchart LR
    caller["Calling service"]
    op["Operator / Postman"]
    subgraph app["app: one deployable, WebFlux, port 8080"]
        core["core<br/>check endpoint, reactive"]
        admin["admin<br/>tenant and rule CRUD"]
    end
    redis[("Redis<br/>counters + cache")]
    pg[("Postgres<br/>tenants + rules")]
    caller -->|"POST /v1/check"| core
    op -->|"/admin/v1/*"| admin
    core --> redis
    core -.->|"cache miss only"| pg
    admin --> pg
    admin -->|"invalidate cache"| redis
```

| Module   | Purpose                                                             |
|----------|---------------------------------------------------------------------|
| `app`    | Spring Boot entry point and configuration; the one deployable jar   |
| `core`   | `/v1/check` hot path, rate-limit algorithms, Lua scripts, Redis access |
| `admin`  | Tenant and rule management API, Flyway migrations                   |
| `common` | Shared entities, DTOs and exceptions                                |
| `infra`  | Docker Compose, end-to-end script, k6 load tests, Postman collection |
| `docs`   | Design plans and notes                                              |

## Getting started

### Prerequisites

- Java 21
- Docker (for Postgres and Redis)

### Run

```bash
# 1. Start Postgres and Redis
docker compose -f infra/docker-compose.yml up -d

# 2. Build all modules
./mvnw install -DskipTests

# 3. Start the service on http://localhost:8080
./mvnw spring-boot:run -pl app
```

Flyway creates the database schema on startup. The defaults match the Docker Compose setup; override them with environment variables: `DB_URL`, `DB_USERNAME`, `DB_PASSWORD`, `REDIS_HOST`, `REDIS_PORT`.

## API usage

**1. Create a tenant**: the response contains the tenant's `id` and `apiKey`.

```bash
curl -X POST http://localhost:8080/admin/v1/tenants \
  -H "Content-Type: application/json" \
  -d '{"name": "my-shop"}'
```

**2. Create a rule**: 5 `POST /pay` requests per 60 seconds.

```bash
curl -X POST http://localhost:8080/admin/v1/rules \
  -H "Content-Type: application/json" \
  -d '{
    "tenantId": "<tenant-id>",
    "endpoint": "/pay",
    "method": "POST",
    "limit": 5,
    "windowSeconds": 60,
    "algorithm": "sliding_window_log"
  }'
```

**3. Check a request**

```bash
curl -i -X POST http://localhost:8080/v1/check \
  -H "Content-Type: application/json" \
  -d '{
    "tenantId": "<tenant-id>",
    "apiKey": "<api-key>",
    "endpoint": "/pay",
    "method": "POST"
  }'
```

| Result               | Status | Body                                                    |
|----------------------|--------|---------------------------------------------------------|
| Allowed              | `200`  | `{"allowed": true, "remaining": 4, "resetAt": "..."}`  |
| Denied               | `429`  | `{"allowed": false, "remaining": 0, "retryAfterSeconds": 42}` |
| No matching rule     | `200`  | `{"allowed": true}`                                     |
| Redis down (fail-open) | `200` | `{"allowed": true, "degraded": true}`                  |

Limited responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` headers; denied ones also carry `Retry-After`.

### Admin endpoints

| Method   | Path                       | Description                  |
|----------|----------------------------|------------------------------|
| `POST`   | `/admin/v1/tenants`        | Register a tenant            |
| `GET`    | `/admin/v1/tenants/{id}`   | Get a tenant                 |
| `POST`   | `/admin/v1/rules`          | Create a rule                |
| `GET`    | `/admin/v1/rules?tenantId={id}` | List a tenant's rules   |
| `PUT`    | `/admin/v1/rules/{id}`     | Update a rule                |
| `DELETE` | `/admin/v1/rules/{id}`     | Delete a rule                |

A Postman collection is in [infra/postman](infra/postman/rate-limiter.postman_collection.json).

## Testing

```bash
# Unit and integration tests (integration tests use Testcontainers, so Docker must be running)
./mvnw test

# End-to-end check against a running service
./infra/e2e/e2e.sh

# k6 load tests: smoke, baseline and Redis outage
docker run --rm -v "$(pwd)/infra/load:/scripts" grafana/k6 run /scripts/smoke.js
```

Load-test results and notes are in [docs/load-testing-notes.md](docs/load-testing-notes.md).

## Roadmap

- Token bucket algorithm
- Metrics and dashboards
- gRPC API
