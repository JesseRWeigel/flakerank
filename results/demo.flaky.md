# Flake ranking

6 of 7 runs were used (10 distinct tests seen).

`score` is the lower bound of the 95% Wilson interval on the failure rate. It is deliberately low when there is little evidence: one failure in three runs scores 0.0615, fifty in a hundred and fifty scores 0.2629, and those are the same rate.

| # | score  | fails | runs | rate  | bucket | quarantine | test                                                        |
|---|--------|-------|------|-------|--------|------------|-------------------------------------------------------------|
| 1 | 0.4365 | 5/6   | 6/6  | 0.833 | flaky  | yes        | t/api.test.js > api > handles a 500 from upstream           |
| 2 | 0.3000 | 4/6   | 6/6  | 0.667 | flaky  | yes        | t/checkout.test.js > checkout > retries the payment webhook |
| 3 | 0.0615 | 1/3   | 3/6  | 0.333 | flaky  | no         | t/api.test.js > applies the coupon                          |
| 4 | 0.0301 | 1/6   | 6/6  | 0.167 | flaky  | no         | t/checkout.test.js > checkout > formats currency            |

## Not flaky, but not fine either

- `t/api.test.js > api > parses the v2 receipt`: **broken** (6 failures in 6 runs)
- `t/api.test.js > parses the v1 receipt`: **insufficient** (1 failures in 1 runs)
- `t/api.test.js > api > sorts results by relevance`: **no_evidence** (0 failures in 0 runs)

## Flaky but not quarantined

- `t/api.test.js > applies the coupon`: score 0.0615 is below the threshold 0.2; not present in the most recent usable run; looks like it was renamed rather than deleted
- `t/checkout.test.js > checkout > formats currency`: score 0.0301 is below the threshold 0.2

## Runs excluded as infrastructure failures

- run `4`: 7 of 7 tests failed (100.0%), against a median of 42.9% across the other 6 runs

## Possible renames

These are reported, never merged. Two histories are not one history because the names look alike.

- `t/api.test.js`: "applies the coupon" last seen in run `3`, "applies the coupon code" first seen in run `5` (similarity 0.872)
