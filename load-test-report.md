# Keyzori load test report

**Test date:** 2 December 2026

**Revision:** `70fc1bdd11e1ed32e49ff7d9b5f4d372919cac1b` on `fix/audit-maintenance`

**Data:** [load-test-metrics.csv](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/load-test-metrics.csv)

## Findings

1. **The first observed overload was at 275 requests/s with a cap of 128 in-flight requests.** The 10-second 250 requests/s stage completed all 2,500 mixed requests. In a separate 15-second run at 275 requests/s, 764 of 4,125 requests returned HTTP 503 (18.5%) and successful-response p95 rose to 848 ms. This brackets the observed onset on this host. The profiles had different window lengths and warm-up histories, so the bracket is an observation rather than a precise capacity threshold.
2. **Overload affected unrelated requests and the process liveness endpoint.** At about 2,000 mixed requests/s with the default cap, all ten group reads and all ten `/live` probes returned 503 while 2,063 workload requests succeeded. The global in-flight gate runs before the liveness exception.
3. **The larger cap coincided with longer queues, slower successful requests and delayed publication.** In the 512-cap profile at 3,463 actual requests/s, success p95 was 7.01 seconds and the slowest success was 7.29 seconds. A separate 55-second run at about 1,000 requests/s with the same cap reproduced multi-second success latency and ended its drain with 2,576 committed events awaiting publication.
4. **Higher offered load reduced useful throughput.** In the default-cap mixed ramp, the server completed 327.2 successful requests/s within the 500 requests/s window and 211.1/s within the 3,000 requests/s window. The 5,000 requests/s target saturated the driver's outstanding-request budget. It actually launched 2,659.3/s.
5. **The test reproduced multi-second latency with much smaller API resource peaks than the production screenshots.** The highest sampled working set was 185.1 MiB, private bytes peaked at 476.8 MiB and CPU peaked at 1.41 logical cores. The observed production memory peak of roughly 2.2 GB and reported use of three to four cores remain unexplained.

## Test setup

- The server ran directly from TypeScript as a separate process on Windows x64 with pinned Bun `1.4.5-canary.1+4ce14ba8b`. The host had an Intel Core i7-13620H with 16 logical processors and about 32 GiB of visible physical memory. The driver and Docker Desktop shared this host with the API.
- Each profile used a fresh disposable PostgreSQL and Redis fixture. The runner defaults to PostgreSQL 18.7 and pins Redis 8.2.11. The harness migrated the fixture with a separate migrator login and started the API with a restricted runtime login. The API bound to loopback. All credentials and data were synthetic. [Fixture launcher](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/scripts/test-services.ts:3)
- The server pool was ten PostgreSQL connections. The experiment varied the configured in-flight cap between 128 and 512. Rate limits remained active but the peer allowance was raised to 100,000 requests/minute and the application allowances for validation and administration to 1,000,000/minute. The driver paused when necessary to stay within the fixture peer quota. The server recorded zero rate-limit or limiter-unavailable rejections during the reported stages.
- The mixed workload comprised 70% valid `POST /validate` and 30% `POST /licenses/consume` across 64 enabled synthetic licences, each with a meter. Consumption used a scoped API key, a fresh idempotency key and an increment of one. The validation-only profile removed metered writes from the workload. Both profiles sent an authenticated `GET /groups?limit=1` and a `GET /live` probe roughly once per second to observe cross-route impact. Probe outcomes are separate from workload totals.
- The driver scheduled arrivals against a monotonic clock. An arrival could be skipped when the client had at least 1,024 outstanding requests or the launch slot was already more than 100 ms late. The last unlaunched slots were counted as skipped. Each request had a 16-second client deadline. After each timed window, the driver waited for outstanding requests, scraped application counters and sampled database state.
- The standard profiles used a six-second warm-up and 10-second load steps. The finer ramp used 15-second steps. The sustained profile sent traffic for 55 seconds and followed it with two recovery windows lasting 12 and 38 seconds. No measured profile hit a memory stop or exited early.

### How to read the measurements

| Measure                | Definition                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target requests/s      | Scheduled workload arrivals per second before the driver's own limits.                                                                                                        |
| Launched requests/s    | Workload requests actually sent by the driver divided by the timed window.                                                                                                    |
| Goodput/s              | Expected successful responses completed within the timed window divided by its duration.                                                                                      |
| Success and 503 counts | Final outcomes of that stage's launched requests, including responses completed during the drain.                                                                             |
| HTTP latency           | Time from client launch through the full response read and the driver's outcome check, including rejection responses.                                                         |
| Successful latency     | The same measurement over responses that matched the endpoint's success contract.                                                                                             |
| CPU in cores           | CPU time over elapsed time. One core is equivalent to 100% of one logical CPU. API samples come from Windows process accounting at roughly 500 ms intervals.                  |
| RAM in MiB             | API working set is resident memory. API private bytes are private committed memory. PostgreSQL and Redis use Docker's reported container memory.                              |
| Unpublished events     | A direct database count of committed activity rows without a publication sequence, sampled after the stage drain. It does not measure the oldest event's age or delivery lag. |
| Transaction failures   | The delta of the server's transaction failure counter between scrapes. It is a process-level metric and can include background jobs.                                          |

The latency columns in the following ramp tables are **successful responses only**. Fast rejections can dominate all-response statistics. At the 3,500/s target with cap 512, the mean over every HTTP response was **183 ms** and overall p95 was **220 ms**. Successful responses averaged **4,158 ms** and their p95 was **7,010 ms**. Both populations are preserved in the CSV.

## Results by workload

### Mixed workload with the default cap of 128

| Target/s | Launched/s | Goodput/s | Success / 503  | Fastest ms | Mean ms | p95 ms  | Slowest ms | API cores mean / peak | API resident peak MiB |
| -------- | ---------- | --------- | -------------- | ---------- | ------- | ------- | ---------- | --------------------- | --------------------- |
| 50       | 50.0       | 49.9      | 500 / 0        | 7.9        | 17.8    | 34.3    | 52.8       | 0.20 / 0.39           | 129.4                 |
| 100      | 100.0      | 99.7      | 1,000 / 0      | 7.1        | 18.2    | 35.6    | 66.8       | 0.33 / 0.42           | 144.6                 |
| 250      | 250.0      | 249.1     | 2,500 / 0      | 9.3        | 39.6    | 112.3   | 192.1      | 0.76 / 0.99           | 162.8                 |
| 500      | 500.0      | 327.2     | 3,400 / 1,600  | 15.2       | 372.9   | 547.5   | 745.9      | 0.86 / 1.17           | 173.5                 |
| 1,000    | 1,000.0    | 228.3     | 2,412 / 7,588  | 52.1       | 545.1   | 807.4   | 972.5      | 0.91 / 1.14           | 174.0                 |
| 1,500    | 1,499.8    | 211.9     | 2,247 / 12,751 | 42.6       | 581.2   | 864.6   | 1,048.2    | 0.87 / 1.02           | 168.8                 |
| 2,000    | 1,999.7    | 193.5     | 2,063 / 17,934 | 52.0       | 637.3   | 1,026.6 | 1,495.8    | 0.89 / 1.14           | 159.1                 |
| 3,000    | 2,999.5    | 211.1     | 2,239 / 27,756 | 40.5       | 584.7   | 877.8   | 991.4      | 0.98 / 1.29           | 159.6                 |
| 5,000    | 2,659.3    | 82.7      | 956 / 25,637   | 93.2       | 1,756.7 | 2,780.0 | 3,225.6    | 0.88 / 1.16           | 148.0                 |

The first 250 requests/s sample already slowed before the first rejections. Successful workload p95 rose from 35.6 ms at 100 requests/s to 112.3 ms at 250, and the probe group-read p95 rose from 38.5 ms to 151.9 ms. At 500 requests/s, 32.0% of the workload was rejected. At the 3,000/s target, 92.5% was rejected despite a near-complete launch rate. Some requests completed successfully during the drain, so the final success counts are higher than the numbers implied by in-window goodput.

At the highest configured target, the driver sent 26,593 of 50,000 scheduled workload requests. It peaked at 1,026 requests in flight including probes, and skipped 23,407 workload slots. The same driver handled 39,998 of 40,000 planned requests in an eight-second lightweight loopback calibration at a nominal 5,000/s. On Keyzori, it sustained 2,999.5 launched requests/s in this mixed profile and 3,499.4/s in validation-only traffic. The calibration establishes the driver's lightweight pacing capability. It does not establish that 5,000/s reached Keyzori, or which layer first slowed the driver's retirement of outstanding requests.

### Finer mixed ramp around the rejection point, cap 128

| Target/s | Launched/s | Goodput/s | Success / 503 | Fastest ms | Mean ms | p95 ms  | Slowest ms | API cores mean / peak | API resident peak MiB |
| -------- | ---------- | --------- | ------------- | ---------- | ------- | ------- | ---------- | --------------------- | --------------------- |
| 275      | 275.0      | 215.8     | 3,361 / 764   | 31.0       | 535.1   | 847.8   | 1,030.4    | 0.88 / 1.21           | 166.7                 |
| 300      | 300.0      | 177.6     | 2,792 / 1,708 | 10.1       | 643.5   | 1,558.5 | 2,422.2    | 0.81 / 1.11           | 175.8                 |
| 325      | 325.0      | 85.3      | 1,408 / 3,467 | 59.1       | 1,396.2 | 2,080.9 | 2,228.8    | 0.79 / 0.98           | 165.3                 |
| 350      | 349.9      | 81.7      | 1,354 / 3,894 | 98.0       | 1,445.6 | 2,019.5 | 2,769.1    | 0.86 / 1.17           | 163.7                 |
| 400      | 400.0      | 63.9      | 1,087 / 4,913 | 86.1       | 1,836.1 | 2,812.1 | 3,290.5    | 0.70 / 0.93           | 157.3                 |
| 450      | 450.0      | 64.1      | 1,090 / 5,660 | 80.4       | 1,834.3 | 3,234.1 | 4,032.2    | 0.71 / 0.96           | 154.2                 |

The 275 requests/s result produced 764 workload rejections, four group-read rejections and seven liveness rejections. The admission counter increased by 775, exactly matching those responses. The later 300 requests/s stage reached 1.56 seconds p95 on successes and the 450 requests/s stage reached 3.23 seconds p95. Because the finer ramp was a separate run with longer windows, its 450 requests/s result and the main ramp's 500 requests/s result should be treated as evidence of variability under pressure. Combining them into a single smooth throughput curve would imply repeatability the test did not measure.

### Mixed ramp with an elevated cap of 512

| Target/s | Launched/s | Goodput/s | Success / 503  | Fastest ms | Mean ms | p95 ms  | Slowest ms | API cores mean / peak | API resident peak MiB |
| -------- | ---------- | --------- | -------------- | ---------- | ------- | ------- | ---------- | --------------------- | --------------------- |
| 100      | 100.0      | 99.8      | 1,000 / 0      | 9.4        | 41.2    | 77.5    | 138.0      | 0.56 / 0.80           | 142.4                 |
| 250      | 250.0      | 163.2     | 2,142 / 358    | 16.8       | 1,680.2 | 4,362.9 | 4,733.2    | 0.82 / 1.06           | 158.4                 |
| 500      | 500.0      | 153.4     | 2,045 / 2,955  | 31.7       | 2,667.7 | 4,524.3 | 4,864.1    | 0.82 / 1.12           | 185.1                 |
| 1,000    | 999.8      | 138.1     | 1,890 / 8,108  | 54.3       | 2,987.6 | 4,766.8 | 4,947.4    | 0.83 / 1.13           | 170.6                 |
| 2,000    | 1,999.8    | 140.8     | 1,920 / 18,078 | 79.4       | 3,052.9 | 4,816.2 | 5,086.0    | 0.92 / 1.20           | 171.2                 |
| 3,500    | 3,463.4    | 92.4      | 1,451 / 33,183 | 372.3      | 4,158.0 | 7,010.3 | 7,292.9    | 0.93 / 1.17           | 161.2                 |

In the ten-second 1,000 requests/s stages, goodput was 228.3/s at cap 128 and 138.1/s at cap 512. Successful p95 was 807 ms and 4,767 ms, respectively. The separate 55-second stage reproduced the longer tail at cap 512. The two cap profiles were sequential runs with different warm-up histories, so this comparison shows that the larger cap did not improve the measured workload. It cannot isolate the cap as the only cause of the difference.

### Validation-only ramp, cap 128

| Target/s | Launched/s | Goodput/s | Success / 503  | Fastest ms | Mean ms | p95 ms | Slowest ms | API cores mean / peak | API resident peak MiB |
| -------- | ---------- | --------- | -------------- | ---------- | ------- | ------ | ---------- | --------------------- | --------------------- |
| 250      | 250.0      | 249.1     | 2,500 / 0      | 10.3       | 60.2    | 241.6  | 297.7      | 0.76 / 0.93           | 149.8                 |
| 500      | 500.0      | 312.8     | 3,255 / 1,745  | 11.4       | 385.5   | 453.2  | 493.0      | 0.95 / 1.19           | 165.9                 |
| 1,000    | 999.8      | 305.2     | 3,179 / 6,819  | 25.1       | 404.8   | 506.9  | 535.1      | 0.86 / 1.02           | 168.0                 |
| 2,000    | 1,999.8    | 301.9     | 3,147 / 16,851 | 29.5       | 416.5   | 501.4  | 563.8      | 0.92 / 1.12           | 165.2                 |
| 3,500    | 3,499.4    | 243.1     | 2,559 / 32,435 | 108.6      | 507.6   | 598.2  | 677.8      | 0.92 / 1.04           | 157.8                 |

Validation alone hit the capacity gate at 500 requests/s and recorded 32,435 workload 503s at 3,499.4 launched requests/s. This profile produced no pending activity events and no measured transaction failures. It establishes that overload can occur without metered writes. At about 2,000 launched requests/s, validation-only p95 was 501 ms with 301.9 good responses/s. Mixed traffic at the same offered rate on the main ramp had p95 1,027 ms and 193.5 good responses/s. Those runs indicate a more severe impact under mixed traffic, while leaving the contribution of individual write-path costs unmeasured.

### Sustained mixed run, cap 512

At the 1,000 requests/s target for 55 seconds, the driver launched 54,998 of 55,000 requests. It received 8,602 valid successes and 46,396 HTTP 503s (84.4%). Goodput during the timed window was 147.1/s. PostgreSQL transaction failures increased by 16 across foreground and background work, and the publication snapshot showed 2,576 pending events.

| Route        | Sent   | OK    | 503    | Successful min ms | Successful mean ms | Successful p95 ms | Successful max ms |
| ------------ | ------ | ----- | ------ | ----------------- | ------------------ | ----------------- | ----------------- |
| all_workload | 54,998 | 8,602 | 46,396 | 79.3              | 3,349.0            | 5,281.9           | 5,732.6           |
| validate     | 38,500 | 6,029 | 32,471 | 79.3              | 2,899.2            | 3,744.0           | 3,866.9           |
| consume      | 16,498 | 2,573 | 13,925 | 290.9             | 4,402.9            | 5,564.3           | 5,732.6           |
| groups_read  | 55     | 11    | 44     | 3,440.8           | 4,393.3            | 5,229.4           | 5,229.4           |
| live         | 55     | 5     | 50     | 0.9               | 3.0                | 8.7               | 8.7               |

The group-read route was outside the generated workload and returned only 11 successes in 55 probes. Successful reads averaged 4.39 seconds. This is direct evidence that the slowdown extended beyond validation and consumption. Liveness usually returned quickly when admitted, but only five of 55 probes were admitted successfully.

## Failure analysis

### Admission explains the bulk of the HTTP 503s

The outer request wrapper counts a request from entry through handler completion. `RequestService.admit()` checks the global active count before route-specific work. Over the cap, it increments the `capacity` counter and throws `SERVICE_UNAVAILABLE`. During the default-cap 2,000 requests/s stage, the application recorded **17,954 capacity rejections**, matching the **17,934 workload 503s** plus **20 probe 503s**. That stage had zero rate-limit, limiter-unavailable or database transaction failures. The process continued completing valid requests during the overload window. At higher load the same HTTP status can also reflect a database deadline, so use the application counters and logs to attribute failures. [Request tracking](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/http/RequestTracker.ts:17) · [Admission gate](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/http/RequestService.ts:26)

### Liveness is coupled to the foreground request budget

The liveness handler is a simple process check and bypasses the peer limiter. The application calls admission before dispatching the route, and the global capacity check runs before the liveness exception. The result is that **a live process can return 503 on every liveness probe for an entire test window**. A supervisor that uses this endpoint to decide when to restart could interpret sustained saturation as a dead process. The test recorded probe responses and did not exercise a supervisor. Across the reported profiles, 247 of 473 liveness probes returned 503, as did 191 of 473 group-read probes. [Application request hook](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/app.ts:48) · [Gate and exception](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/http/RequestService.ts:26) · [Liveness handler](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/plugins/health/index.ts:12)

| Profile             | Target/s | Group reads OK / sent | Group p95 ms | Liveness OK / sent | Liveness p95 ms |
| ------------------- | -------- | --------------------- | ------------ | ------------------ | --------------- |
| Mixed, cap 128      | 250      | 10/10                 | 151.9        | 10/10              | 1.3             |
| Mixed, cap 128      | 275      | 11/15                 | 979.9        | 8/15               | 5.2             |
| Mixed, cap 128      | 500      | 8/10                  | 545.9        | 5/10               | 1.2             |
| Mixed, cap 128      | 1,000    | 5/10                  | 808.5        | 1/10               | 1.7             |
| Mixed, cap 128      | 2,000    | 0/10                  | N/A          | 0/10               | N/A             |
| Mixed, cap 512      | 3,500    | 0/10                  | N/A          | 0/10               | N/A             |
| 55 s mixed, cap 512 | 1,000    | 11/55                 | 5,229.4      | 5/55               | 8.7             |

Probe samples are small, particularly when most requests were rejected. The p95 column uses the successful sample only. Where a route had zero successes, the reported success latency is unavailable.

### Activity publication can remain behind after HTTP recovers

A successful consumption updates the licence meter and writes its ledger entry, audit record and activity event within one database transaction. The publisher separately assigns a sequence. In the tested build it runs on a one-second tick and can attempt up to four 250-row batches within a 750 ms pass budget. A failed background pass schedules a retry with exponential backoff capped at 30 seconds. [Consumption transaction](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/plugins/licenses/LicenseUsage.ts:95) · [Publication transaction](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/plugins/activity/ActivityService.ts:91) · [Publisher scheduling](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/ServerLifecycle.ts:149) · [Retry and backoff](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/ServerLifecycle.ts:244)

- In the 512-cap ramp, unpublished activity grew from 359 after the 250/s stage to 2,138 after the 3,500/s stage. The first 12-second recovery window returned 240 of 240 valid workload responses at 37.5 ms p95, while the database snapshot still showed **2,210 unpublished events**. The logged publication timeouts and the delayed backlog recovery explain why an HTTP-only recovery check would miss this failure mode. [Elevated-cap server log](/C:/Users/LilSnibbi/AppData/Local/Keyzori/load-tests/70fc1bd-ramp/mixed_512-server.log)
- The 55-second sustained run had 2,576 pending events after load and three after the first 12 seconds of recovery. The remaining 38-second sample stayed at three. Background logs recorded five publication timeouts, five activity-observation timeouts and five webhook-queue-observation timeouts. No webhook deliveries were exercised. The observation failures indicate that monitoring can lag during load. [Sustained server log](/C:/Users/LilSnibbi/AppData/Local/Keyzori/load-tests/70fc1bd-ramp/mixed_hold_512-server.log)
- The snapshots are consistent with different retry timing when load dropped. They provide no exact catch-up timestamp or age distribution. A residual count of a few rows during recovery is consistent with new consumption events still arriving.

| Profile        | Window | Workload OK / sent | Workload p95 ms | Probe 503s | API resident peak MiB | Unpublished at snapshot |
| -------------- | ------ | ------------------ | --------------- | ---------- | --------------------- | ----------------------- |
| mixed_default  | 12 s   | 240/240            | 49.2            | 0          | 135.9                 | 3                       |
| mixed_512      | 12 s   | 240/240            | 37.5            | 0          | 146.6                 | 2210                    |
| validation_128 | 12 s   | 240/240            | 78.8            | 0          | 138.7                 | 0                       |
| mixed_narrow   | 12 s   | 240/240            | 99.4            | 0          | 142.7                 | 4                       |
| mixed_hold_512 | 12 s   | 240/240            | 42.7            | 0          | 160.9                 | 3                       |
| mixed_hold_512 | 38 s   | 760/760            | 56.0            | 0          | 123.9                 | 3                       |

### The database samples narrow the investigation

HTTP work and background publication use the same configured database pool. The transaction path reserves a connection before executing the callback. The sustained run sampled PostgreSQL activity every two seconds using an observer connection. Twenty-seven of the 28 load snapshots showed at least one session idle in a transaction with wait event `ClientRead`, with as many as ten such sessions in one snapshot. Nine snapshots showed `WalSync`. No snapshot recorded wait type `Lock`. The sampling query took about 1.7 to 8.1 ms in that run. [Service wiring](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/ServerServices.ts:56) · [Database reservation and budgets](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/src/core/database/Database.ts:75) · [Raw PostgreSQL observations](/C:/Users/LilSnibbi/AppData/Local/Keyzori/load-tests/70fc1bd-ramp/sustained-postgres-waits.json)

This supports investigating time spent holding a reserved connection between SQL commands and time waiting to acquire one. The snapshots cannot distinguish application scheduling delays, runtime or network round trips, transaction structure and pool queueing. They also cannot rule out short lock waits between samples. The evidence establishes saturation at the HTTP admission gate and deadline failures in background work. Precise attribution of successful-request latency still needs timings for pool acquisition, connection hold time, SQL execution and response completion.

## CPU and memory

| Measurement                 | Highest sample across API stages | Stage                                  |
| --------------------------- | -------------------------------: | -------------------------------------- |
| API CPU usage               |                       1.41 cores | 1,000/s sustained, cap 512             |
| API mean CPU over a stage   |                       0.98 cores | 3,000/s mixed, cap 128                 |
| API resident working set    |                        185.1 MiB | 500/s mixed, cap 512                   |
| API private bytes           |                        476.8 MiB | 500/s mixed, cap 512                   |
| PostgreSQL CPU usage        |                       0.80 cores | 500/s mixed, cap 128                   |
| PostgreSQL container memory |                        151.6 MiB | 20/s recovery after cap-128 mixed ramp |
| Redis CPU usage             |                       0.09 cores | 1,000/s sustained, cap 512             |
| Redis container memory      |                         6.83 MiB | 1,000/s mixed, cap 512                 |

The API went from a peak resident working set of 121.2 MiB in the sustained profile's warm-up to 183.4 MiB during its 55-second load and 123.9 MiB in the final 38-second recovery window. Working set and private bytes measure different things and should be plotted as separate series. The run establishes a latency and availability failure within the sampled memory envelope. Host type, dataset size, request mix, run duration, and the lack of live webhook receivers or WebSocket subscribers limit what it says about the reported production resource build-up.

## Accounting and integrity

The CSV contains **185 rows over 39 stages**. The 38 API stages recorded 369,060 scheduled workload arrivals. The driver launched 345,259 and skipped 23,801. The API returned 64,659 valid successes and 280,600 workload 503s. There were zero 429s, other 5xx responses, transport errors, client timeouts or malformed successes in the workload and the probe rows. Probe traffic and the echo calibration are tracked separately.

| Profile        | API stages | Scheduled | Launched | Successful | 503    | Driver skipped | Transaction failure counter Δ |
| -------------- | ---------- | --------- | -------- | ---------- | ------ | -------------- | ----------------------------- |
| mixed_default  | 11         | 134,360   | 110,943  | 17,677     | 93,266 | 23,417         | 1                             |
| mixed_512      | 8          | 73,860    | 73,490   | 10,808     | 62,682 | 370            | 17                            |
| validation_128 | 7          | 72,860    | 72,850   | 15,000     | 57,850 | 10             | 0                             |
| mixed_narrow   | 8          | 31,860    | 31,858   | 11,452     | 20,406 | 2              | 10                            |
| mixed_hold_512 | 4          | 56,120    | 56,118   | 9,722      | 46,396 | 2              | 16                            |

For the four mixed profiles, the final usage ledger row counts and meter totals matched the acknowledged consumption counts exactly. Across those runs there were **14,866** committed increments and acknowledged writes. The driver's `uncertain_consumes_total` column is a conservative diagnostic bucket that includes 503 responses. It does not imply that those writes committed. Validation-only left the ledger and meter total at zero. These are aggregate reconciliation checks over synthetic one-unit writes.

## Evidence retained and open questions

- The 250 to 275 requests/s bracket is specific to this host, mix and sequence of stages. Repeated holds at equal durations around that boundary would establish run-to-run spread. An independent driver host and longer runs on the normal production platform would reduce interference from the shared Windows and Docker Desktop setup.
- Per-operation timing would distinguish HTTP dispatch, authentication/settings reads, database reservation, transaction execution and response handling. PostgreSQL snapshots and the transaction-failure counter alone cannot assign costs to those phases.
- The production reports involve a substantially larger memory rise and use of more CPU cores. A longer run with realistic data sizes, stream subscribers and webhook receivers, plus process, container and heap measurements on the same clock, would make the comparison more direct.
- For charting, filter to `stage=ramp` and `route=all_workload` for overall curves. Use `launch_rps` on the horizontal axis and separate the profiles. Plot goodput and rejection rate beside latency. The per-route rows repeat stage-wide CPU, memory and counter deltas, so summing those fields across routes would double-count the measurements.

[Raw CSV](/C:/Users/LilSnibbi/Desktop/Projects/Keyzori/load-test-metrics.csv) · [Benchmark harness](/C:/Users/LilSnibbi/AppData/Local/Keyzori/load-tests/70fc1bd-ramp/ramp.mts) · [CSV verifier](/C:/Users/LilSnibbi/AppData/Local/Keyzori/load-tests/70fc1bd-ramp/verify.py) · [Sustained stage log](/C:/Users/LilSnibbi/AppData/Local/Keyzori/load-tests/70fc1bd-ramp/mixed_hold_512.log)
