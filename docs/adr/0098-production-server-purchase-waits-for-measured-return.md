# ADR-0098: The Production Server Purchase Waits for a Measured Net Return

**Status:** Accepted
**Date:** 2026-12
**Related:** [ADR-0024](./0024-pod-spread-across-nodes.md), [ADR-0097](./0097-trainer-measurement-gate-until-2027-02-28.md), [KUBERNETES.md](../deployment/KUBERNETES.md), issue #3782
**Verified by:** manual review 2026-12-09 (purchase decision, no code)

## Context

Production is planned on a home server to buy (4 000 €) with a high-availability topology. Estimated running cost: 150 to 296 €/month, plus 100 €/month of development. No capital is engaged and no net return is measured. The break-even capital is 9 000 € to 47 000 € depending on the target and the scope. Owner decision on issue #3782 (2026-12-09): option B.

## Decision

1. Paper trading runs on the existing staging (the owner's workstation).
2. The server is bought when both hold: 30 days of measured paper trading, and engaged capital at least the annual cost divided by the measured net return.
3. The power draw is measured with a wattmeter before any purchase.

## Consequences

- The cost table of `KUBERNETES.md` receives the break-even capital and the measured return.
- The production deploy target is removed until this ADR is decided (issue #3905): `deploy.yml` deploys staging only, with one kubeconfig; no production overlay, chart values, SOPS file or deploy gate. It is recreated, with its prerequisites, when the server is bought.
- The 30 days depend on the availability of the staging workstation and may be interrupted.
- Abandon criterion: if at 2027-06-30 paper trading does not show a net annualised return of at least 10 % with a drawdown of at most 5 %, the purchase is dropped and the production topology leaves the roadmap.

## Alternatives Considered

- Buy now (A): 4 000 € and 150 to 296 €/month with no return.
- Single-node production (C): cheaper, but less resilient; not costed.
