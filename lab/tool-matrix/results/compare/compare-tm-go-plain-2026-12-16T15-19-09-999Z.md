# tm-go-plain: window A vs window B

- **A**: 2026-12-16T15:15:40.000Z → 2026-12-16T15:17:10.000Z; version v1-a; container 449d455944ab
- **B**: 2026-12-16T15:17:30.000Z → 2026-12-16T15:19:00.000Z; version v1-b; container ec3aa510a845

## CPU per function (Metric A, C, B2), stock agent + collector call counts. App CPU: 17105.3 → 32947.4 ms

| function | CPU ms (A → B) | share of app CPU (A → B) | change, points | calls (A → B) | CPU µs per call (A → B) |
|---|---|---|---|---|---|
| main.scoreOrders | 13631.6 → 28842.1 | 79.7% → 87.5% | +7.8 | 2102 → 2100 | 6485.1 → 13734.3 |
| main.listProducts | 157.9 → 631.6 | 0.9% → 1.9% | +1.0 | 3690 → 3539 | 42.8 → 178.5 |
| main.getShippingQuote | 0.0 → 157.9 | 0.0% → 0.5% | +0.5 | 3694 → 3494 | 0.0 → 45.2 |
| main.saveReceiptSync | 157.9 → 157.9 | 0.9% → 0.5% | -0.4 | 2216 → 2199 | 71.3 → 71.8 |

## net waits per function (Metric B1), collector

| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |
|---|---|---|---|
| main.listProducts | 3713 → 3604 | 113812.2 → 109244.9 | 30.65 → 30.31 |

## fsync waits per function (Metric B1), collector

| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |
|---|---|---|---|
| main.saveReceiptSync | 2215 → 2199 | 2193.4 → 2042.9 | 0.99 → 0.93 |
